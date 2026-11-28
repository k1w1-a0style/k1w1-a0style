import { useCallback, useRef, useState } from "react";
import { Alert } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

import {
  createConfigAndSecretsBackupPayload,
  type SecretBackupPayloadV1,
  type SecureBackupPayloadV1,
  type SecureBackupScope,
} from "../../../lib/appInfoScopedBackup";
import { STORAGE_KEYS, legacyClientServiceRoleStorageKeys } from "../../../lib/storageKeys";
import { getSupabaseAnonKey, saveSupabaseAnonKey } from "../../../lib/supabaseAnonKeyStorage";
import { easProjectIdKeyForRepo, persistScopedEasProjectId, readScopedEasProjectId } from "../../../lib/easProjectIdScope";
import { normalizeStoredSupabaseRaw } from "../../ConnectionsScreen/utils/validation";
import {
  deleteAndroidKeystoreExportAdminKey,
  deleteExpoToken,
  deleteGitHubToken,
  deleteSigningAdminKey,
  deleteSigningMasterKey,
  deleteWorkflowAdminKey,
  getAndroidKeystoreExportAdminKey,
  getExpoToken,
  getGitHubToken,
  getSigningAdminKey,
  getSigningMasterKey,
  getWorkflowAdminKey,
  saveAndroidKeystoreExportAdminKey,
  saveExpoToken,
  saveGitHubToken,
  saveSigningAdminKey,
  saveSigningMasterKey,
  saveWorkflowAdminKey,
} from "../../../infra/github/githubService";
import { safeFormatBackupDate, sanitizeAiConfigFromBackup } from "../../../lib/appInfoBackup";
import { logger } from "../../../lib/logger";
import { recoverFromPendingJournal, runRecoverableCommit } from "../../../lib/recoverableCommit";
import { getSecureBackupExportSuccessMessage, getSecureBackupImportScopeText } from "./appInfoSecureBackupUiHelpers";
import {
  createCollectedSecretBackupPayload,
  hydrateGitHubSelectionFromBackup,
  persistAppliedSecretTokens,
  readAppliedSecretTokens,
} from "./appInfoSecretFlowHelpers";
import { resolveEasProjectIdImportDecision } from "./easProjectIdImportHelpers";
import { importEncryptedScopedBackup, exportEncryptedScopedBackup } from "./importExportHelpers";
import { getImportExportErrorMessage, isImportExportAborted } from "./importExportErrorHelpers";
import {
  isValidDerivedStatusSnapshot,
  resetDerivedStatusAfterSecretImport,
  restoreDerivedStatusAfterSecretImportRollback,
  snapshotDerivedStatusBeforeSecretImport,
  type SecretImportDerivedStatusSnapshot,
} from "./secretImportStatusReset";
import type { AIConfig } from "../../../contexts/AIContext/models";
import { loadSecureApiKeys } from "../../../contexts/AIContext/helpers";

export type SecureBackupRequest =
  | { mode: "export"; scope: SecureBackupScope }
  | { mode: "import" };

type SecureBackupImportSnapshot = {
  secrets: SecretBackupPayloadV1;
  derivedStatus: SecretImportDerivedStatusSnapshot;
  aiConfig?: AIConfig;
  projectId?: string;
  connections?: {
    supabaseRaw: string | null;
    supabaseUrl: string | null;
    easTarget?: { repoFullName: string; value: string | null };
  };
};

type SecureBackupImportJournalSnapshot = {
  derivedStatus: SecretImportDerivedStatusSnapshot;
  secureRollbackSnapshotStored: true;
};

const SECURE_BACKUP_IMPORT_JOURNAL_KEY = "secure_backup_import_recoverable_journal_v1";
let secureBackupInProgress = false;

export const SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY = "secure_backup_import_recoverable_snapshot_v1";

function isValidSecureBackupImportSnapshot(value: unknown): value is SecureBackupImportSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const parsed = value as Partial<SecureBackupImportSnapshot>;
  return parsed.secrets?.kind === "secret-snapshot" &&
    parsed.secrets.version === 1 &&
    Boolean(parsed.secrets.connections && parsed.secrets.tokens && parsed.secrets.ciSecrets && parsed.secrets.github) &&
    Array.isArray(parsed.secrets.github.recentRepos) &&
    isValidDerivedStatusSnapshot(parsed.derivedStatus);
}

export async function persistSecureBackupImportRollbackSnapshot(snapshot: SecureBackupImportSnapshot): Promise<void> {
  await SecureStore.setItemAsync(SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY, JSON.stringify(snapshot));
}

export async function readSecureBackupImportRollbackSnapshot(): Promise<SecureBackupImportSnapshot | null> {
  const raw = await SecureStore.getItemAsync(SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Secure-Backup-Rollback-Snapshot ist beschädigt.");
  }
  if (!isValidSecureBackupImportSnapshot(parsed)) {
    throw new Error("Secure-Backup-Rollback-Snapshot ist unvollständig.");
  }
  return parsed;
}

export async function clearSecureBackupImportRollbackSnapshot(): Promise<void> {
  await SecureStore.deleteItemAsync(SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY);
}

async function restoreOptionalStorageValue(key: string, value: string | null): Promise<void> {
  if (value === null) {
    await AsyncStorage.removeItem(key);
  } else {
    await AsyncStorage.setItem(key, value);
  }
}

type GitHubSelectionDeps = {
  activeRepo: string | null;
  activeBranch: string | null;
  recentRepos: string[];
  replaceRecentRepos: (repos: string[]) => Promise<void>;
  setLinkedRepo: (repo: string | null, branch: string | null, expectedProjectId?: string, skipIfProjectChanged?: boolean) => Promise<void>;
};

async function removeLegacyClientServiceRoleKeys(): Promise<void> {
  const keys = legacyClientServiceRoleStorageKeys();
  const results = await Promise.allSettled(keys.map((key) => AsyncStorage.removeItem(key)));
  const failedKeys = results
    .map((result, index) => (result.status === "rejected" ? keys[index] : null))
    .filter((entry): entry is string => Boolean(entry));

  if (failedKeys.length > 0) {
    logger.warn("[useAppInfoScreen] Legacy Service-Role-Keys konnten nicht vollstaendig bereinigt werden.", {
      failedKeys,
    });
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return getImportExportErrorMessage(error, fallback);
}

function isAbortLikeError(error: unknown): boolean {
  return isImportExportAborted(error);
}

export function getSecureBackupImportSuccessMessage(input: {
  scopeText: string;
  exportDate: string;
  needsCryptoUpgrade: boolean;
}): string {
  const upgradeNote = input.needsCryptoUpgrade
    ? "\n\nHinweis: Dieses Backup nutzte einen älteren Crypto-/KDF-Stand. Inhalte wurden importiert, aber für einen aktuellen gesicherten Backup-Stand ist jetzt ein neuer Export erforderlich."
    : "";
  return `Gesichertes Backup wurde importiert. Wiederhergestellt: ${input.scopeText}.\n\nBackup-Datum: ${input.exportDate}${upgradeNote}\n\nProjektdateien, Chats und ZIP-Inhalte wurden nicht berührt.`;
}

export function useAppInfoSecureBackupFlow(params: {
  config: AIConfig;
  applyImportedConfig: (next: AIConfig) => Promise<void>;
  projectId?: string;
  assertImportedConfigAllowed: (next: AIConfig) => void;
  github: GitHubSelectionDeps;
}) {
  const { config, applyImportedConfig, assertImportedConfigAllowed, github } = params;
  const [secureBackupRequest, setSecureBackupRequest] = useState<SecureBackupRequest | null>(null);
  const [secureBackupBusy, setSecureBackupBusy] = useState(false);
  const activeProjectIdRef = useRef(params.projectId);
  activeProjectIdRef.current = params.projectId;

  const collectSecretBackupPayload = useCallback(async () => {
    const [githubToken, expoToken, workflowAdminKey, androidKeystoreExportAdminKey, signingAdminKey, signingMasterKey] = await Promise.all([
      getGitHubToken(true),
      getExpoToken(true),
      getWorkflowAdminKey(true),
      getAndroidKeystoreExportAdminKey(),
      getSigningAdminKey(),
      getSigningMasterKey(),
    ]);

    const [supabaseRaw, supabaseUrl, supabaseAnonKey, easProjectId] = await Promise.all([
      AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_RAW),
      AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL),
      getSupabaseAnonKey(true),
      readScopedEasProjectId(github.activeRepo),
    ]);

    const normalizedSupabaseRaw = normalizeStoredSupabaseRaw(supabaseRaw ?? "", supabaseUrl ?? "");

    return createCollectedSecretBackupPayload({
      connections: {
        supabaseRaw: normalizedSupabaseRaw,
        supabaseUrl: supabaseUrl ?? "",
        supabaseAnonKey: supabaseAnonKey ?? "",
        easProjectId: easProjectId ?? "",
      },
      tokens: { githubToken, expoToken, workflowAdminKey, androidKeystoreExportAdminKey, signingAdminKey, signingMasterKey },
      github: {
        linkedRepo: github.activeRepo,
        linkedBranch: github.activeBranch,
        recentRepos: github.recentRepos,
      },
    });
  }, [github.activeRepo, github.activeBranch, github.recentRepos]);

  const persistImportedConnectionSecrets = useCallback(async (payload: SecretBackupPayloadV1) => {
    const c = payload.connections;
    const importRepoScope = payload.github.linkedRepo ?? null;
    const normalizedSupabaseRaw = normalizeStoredSupabaseRaw(c.supabaseRaw, c.supabaseUrl);
    const easProjectIdDecision = resolveEasProjectIdImportDecision(c.easProjectId);

    await removeLegacyClientServiceRoleKeys();
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_RAW, normalizedSupabaseRaw);
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_URL, c.supabaseUrl);
    await saveSupabaseAnonKey(c.supabaseAnonKey, true);

    if (easProjectIdDecision.mode === "skip-invalid") {
      logger.warn("[useAppInfoScreen] Ignoriere ungueltige EAS Project ID aus Secret-Import.");
      return;
    }
    await persistScopedEasProjectId({
      projectId: easProjectIdDecision.mode === "set" ? easProjectIdDecision.value : "",
      repoFullName: importRepoScope,
    });
  }, []);

  const persistImportedTokenSecrets = useCallback(async (payload: SecretBackupPayloadV1) => {
    const tokens = readAppliedSecretTokens(payload);
    await persistAppliedSecretTokens(tokens, {
      saveGitHubToken,
      deleteGitHubToken: () => deleteGitHubToken(true),
      saveExpoToken,
      deleteExpoToken: () => deleteExpoToken(true),
      saveWorkflowAdminKey,
      deleteWorkflowAdminKey: () => deleteWorkflowAdminKey(true),
      saveAndroidKeystoreExportAdminKey,
      deleteAndroidKeystoreExportAdminKey: () => deleteAndroidKeystoreExportAdminKey(true),
      saveSigningAdminKey,
      deleteSigningAdminKey: () => deleteSigningAdminKey(true),
      saveSigningMasterKey,
      deleteSigningMasterKey: () => deleteSigningMasterKey(true),
    });
  }, []);

  const hydrateImportedGitHubSelection = useCallback(async (payload: SecretBackupPayloadV1, projectId?: string, restoring = false) => {
    await hydrateGitHubSelectionFromBackup(payload.github, {
      replaceRecentRepos: github.replaceRecentRepos,
      setLinkedRepo: async (repo, branch, expectedProjectId, skipIfProjectChanged) => {
        if (restoring && expectedProjectId && expectedProjectId !== activeProjectIdRef.current) return;
        await github.setLinkedRepo(repo, branch, expectedProjectId, skipIfProjectChanged);
      },
    }, projectId, restoring);
  }, [github.replaceRecentRepos, github.setLinkedRepo]);

  const applySecretBackupPayloadCore = useCallback(async (payload: SecretBackupPayloadV1, projectId?: string, restoring = false) => {
    await persistImportedConnectionSecrets(payload);
    await persistImportedTokenSecrets(payload);
    await hydrateImportedGitHubSelection(payload, projectId, restoring);
  }, [hydrateImportedGitHubSelection, persistImportedConnectionSecrets, persistImportedTokenSecrets]);

  const openSecureBackupFlow = useCallback((request: SecureBackupRequest) => {
    setSecureBackupRequest(request);
  }, []);

  const handleExportSecretsBackup = useCallback(() => {
    openSecureBackupFlow({ mode: "export", scope: "secrets" });
  }, [openSecureBackupFlow]);

  const handleExportConfigSecretsBackup = useCallback(() => {
    openSecureBackupFlow({ mode: "export", scope: "config-secrets" });
  }, [openSecureBackupFlow]);

  const handleImportSecureBackup = useCallback(() => {
    Alert.alert(
      "⚠️ Gesichertes Backup importieren",
      "Dieses Backup stellt nur Secrets/Tokens/Connections und optional die AI-/KI-Konfiguration wieder her. Projektdateien, Chats und ZIP-Inhalte gehören nicht in diesen Pfad. Fortfahren?",
      [
        { text: "Abbrechen", style: "cancel" },
        {
          text: "Weiter",
          style: "destructive",
          onPress: () => openSecureBackupFlow({ mode: "import" }),
        },
      ],
    );
  }, [openSecureBackupFlow]);

  const closeSecureBackupPrompt = useCallback(() => {
    if (secureBackupBusy) return;
    setSecureBackupRequest(null);
  }, [secureBackupBusy]);

  const runSecureBackupExport = useCallback(async (passphrase: string, scope: SecureBackupScope) => {
    const secretPayload = await collectSecretBackupPayload();
    const payload: SecureBackupPayloadV1 =
      scope === "secrets"
        ? secretPayload
        : createConfigAndSecretsBackupPayload({ aiConfig: config, secrets: secretPayload });

    const result = await exportEncryptedScopedBackup({ scope, passphrase, payload });

    Alert.alert(
      "✅ Export erfolgreich",
      getSecureBackupExportSuccessMessage({ scope, fileName: result.fileName }),
    );
  }, [collectSecretBackupPayload, config]);

  const restoreImportSnapshot = useCallback(async (snapshot: SecureBackupImportSnapshot) => {
    if (!isValidSecureBackupImportSnapshot(snapshot)) {
      throw new Error("Secure-Backup-Rollback-Snapshot ist unvollständig.");
    }
    await applySecretBackupPayloadCore(snapshot.secrets, snapshot.projectId, true);
    if (snapshot.connections) {
      await restoreOptionalStorageValue(STORAGE_KEYS.SUPABASE_RAW, snapshot.connections.supabaseRaw);
      await restoreOptionalStorageValue(STORAGE_KEYS.SUPABASE_URL, snapshot.connections.supabaseUrl);
      if (snapshot.connections.easTarget) {
        const key = easProjectIdKeyForRepo(snapshot.connections.easTarget.repoFullName);
        if (!key) throw new Error("Das EAS-Ziel des Rollback-Snapshots ist ungültig.");
        await restoreOptionalStorageValue(key, snapshot.connections.easTarget.value);
      }
    }
    if (snapshot.aiConfig) await applyImportedConfig(snapshot.aiConfig);
    await restoreDerivedStatusAfterSecretImportRollback(snapshot.derivedStatus);
  }, [applyImportedConfig, applySecretBackupPayloadCore]);

  const recoverInterruptedImport = useCallback(async () => {
    const recovered = await recoverFromPendingJournal<SecureBackupImportSnapshot | SecureBackupImportJournalSnapshot>({
      journalKey: SECURE_BACKUP_IMPORT_JOURNAL_KEY,
      flow: "secure_backup_import",
      restoreSnapshot: async (snapshot) => {
        if ("secrets" in snapshot) {
          await restoreImportSnapshot(snapshot);
          return;
        }
        const secureRollbackSnapshot = await readSecureBackupImportRollbackSnapshot();
        if (!secureRollbackSnapshot || snapshot.secureRollbackSnapshotStored !== true) {
          throw new Error("Wiederherstellung nach vorherigem Import-Abbruch nicht möglich: Rollback-Snapshot fehlt.");
        }
        await restoreImportSnapshot(secureRollbackSnapshot);
      },
    });
    if (recovered) {
      await clearSecureBackupImportRollbackSnapshot().catch(() =>
        logger.warn("[useAppInfoScreen] Abgeschlossener Rollback-Snapshot konnte nicht entfernt werden."),
      );
    }
    return recovered;
  }, [restoreImportSnapshot]);

  const runSecureBackupImport = useCallback(async (passphrase: string) => {
    const projectId = activeProjectIdRef.current;
    if (!projectId) throw new Error("Öffne ein Projekt, bevor du ein Backup importierst.");
    const result = await importEncryptedScopedBackup(passphrase);
    if (projectId !== activeProjectIdRef.current) {
      throw new Error("Das aktive Projekt wurde während des Imports gewechselt.");
    }
    const imported = result.data;
    const importedAiConfig = imported.kind === "config-secret-snapshot"
      ? sanitizeAiConfigFromBackup(imported.aiConfig, config)
      : null;
    const secretPayload = imported.kind === "config-secret-snapshot" ? imported.secrets : imported;
    if (importedAiConfig) {
      assertImportedConfigAllowed(importedAiConfig);
      const secureKeys = await loadSecureApiKeys();
      if (secureKeys.state === "unreadable") {
        throw new Error("Die aktuellen KI-Schlüssel konnten für den Rollback nicht gelesen werden.");
      }
    }
    const importRepoScope = secretPayload.github.linkedRepo;
    const easTargetKey = easProjectIdKeyForRepo(importRepoScope);
    const [rollbackSecrets, rollbackDerivedStatus, supabaseRaw, supabaseUrl, targetProjectId] = await Promise.all([
      collectSecretBackupPayload(),
      snapshotDerivedStatusBeforeSecretImport(),
      AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_RAW),
      AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL),
      easTargetKey ? AsyncStorage.getItem(easTargetKey) : null,
    ]);

    if (projectId !== activeProjectIdRef.current) {
      throw new Error("Das aktive Projekt wurde während des Imports gewechselt.");
    }
    const rollbackSnapshot: SecureBackupImportSnapshot = {
      secrets: rollbackSecrets,
      derivedStatus: rollbackDerivedStatus,
      aiConfig: importedAiConfig ? config : undefined,
      projectId,
      connections: {
        supabaseRaw,
        supabaseUrl,
        easTarget: easTargetKey && importRepoScope
          ? { repoFullName: importRepoScope, value: targetProjectId }
          : undefined,
      },
    };
    await persistSecureBackupImportRollbackSnapshot(rollbackSnapshot);
    try {
      await runRecoverableCommit<SecureBackupImportSnapshot, SecureBackupImportJournalSnapshot>({
        journalKey: SECURE_BACKUP_IMPORT_JOURNAL_KEY,
        flow: "secure_backup_import",
        snapshot: rollbackSnapshot,
        journalSnapshot: {
          derivedStatus: rollbackDerivedStatus,
          secureRollbackSnapshotStored: true,
        },
        apply: async () => {
          if (projectId !== activeProjectIdRef.current) {
            throw new Error("Das aktive Projekt wurde während des Imports gewechselt.");
          }
          await applySecretBackupPayloadCore(secretPayload, projectId);
          if (importedAiConfig) await applyImportedConfig(importedAiConfig);
          await resetDerivedStatusAfterSecretImport();
          if (projectId !== activeProjectIdRef.current) {
            throw new Error("Das aktive Projekt wurde während des Imports gewechselt.");
          }
        },
        rollback: restoreImportSnapshot,
      });
    } finally {
      try {
        if (await AsyncStorage.getItem(SECURE_BACKUP_IMPORT_JOURNAL_KEY) === null) {
          await clearSecureBackupImportRollbackSnapshot();
        }
      } catch {
        logger.warn("[useAppInfoScreen] Abgeschlossener Rollback-Snapshot konnte nicht entfernt werden.");
      }
    }

    const exportDate = safeFormatBackupDate(result.exportDate);
    const scopeText = getSecureBackupImportScopeText(imported);
    Alert.alert(
      "✅ Import erfolgreich",
      getSecureBackupImportSuccessMessage({
        scopeText,
        exportDate,
        needsCryptoUpgrade: result.needsCryptoUpgrade,
      }),
    );
  }, [applySecretBackupPayloadCore, applyImportedConfig, assertImportedConfigAllowed, collectSecretBackupPayload, config, restoreImportSnapshot]);

  const handleSubmitSecureBackupPassphrase = useCallback(async (passphrase: string) => {
    if (!secureBackupRequest || secureBackupInProgress) return;

    secureBackupInProgress = true;
    setSecureBackupBusy(true);
    try {
      if (await recoverInterruptedImport()) {
        Alert.alert("Wiederherstellung abgeschlossen", "Der frühere Import wurde zurückgerollt. Starte den Backup-Vorgang erneut, um fortzufahren.");
        return;
      }
      if (secureBackupRequest.mode === "export") {
        await runSecureBackupExport(passphrase, secureBackupRequest.scope);
      } else {
        await runSecureBackupImport(passphrase);
      }
      setSecureBackupRequest(null);
    } catch (error: unknown) {
      if (isAbortLikeError(error)) {
        logger.info("[useAppInfoScreen] Secure-Backup-Flow wurde abgebrochen.");
      } else {
        Alert.alert("Fehler beim gesicherten Backup", getErrorMessage(error, "Backup fehlgeschlagen"));
      }
    } finally {
      secureBackupInProgress = false;
      setSecureBackupBusy(false);
    }
  }, [secureBackupRequest, recoverInterruptedImport, runSecureBackupExport, runSecureBackupImport]);

  return {
    secureBackupRequest,
    secureBackupBusy,
    closeSecureBackupPrompt,
    handleSubmitSecureBackupPassphrase,
    handleExportSecretsBackup,
    handleExportConfigSecretsBackup,
    handleImportSecureBackup,
  };
}
