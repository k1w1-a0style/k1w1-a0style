import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { TOKEN_KEYS } from "../shared/constants/tokens";
import { STORAGE_KEYS } from "../lib/storageKeys";
import { persistScopedEasProjectId, readScopedEasProjectId } from "../lib/easProjectIdScope";
import { Alert } from "react-native";
import { act, renderHook, waitFor } from "@testing-library/react-native";

import {
  persistSecureBackupImportRollbackSnapshot,
  SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY,
  useAppInfoSecureBackupFlow,
} from "../screens/AppInfoScreen/hooks/useAppInfoSecureBackupFlow";
import { createSecretBackupPayload } from "../lib/appInfoScopedBackup";
import type { AIConfig } from "../contexts/AIContext/models";

jest.mock("../screens/AppInfoScreen/hooks/importExportHelpers", () => ({
  exportEncryptedScopedBackup: jest.fn(),
  importEncryptedScopedBackup: jest.fn(),
}));

const { exportEncryptedScopedBackup, importEncryptedScopedBackup } = jest.requireMock("../screens/AppInfoScreen/hooks/importExportHelpers") as {
  exportEncryptedScopedBackup: jest.Mock;
  importEncryptedScopedBackup: jest.Mock;
};

const baseConfig: AIConfig = {
  version: 1,
  selectedChatProvider: "openai",
  selectedChatMode: "gpt-5.4-mini",
  selectedAgentProvider: "openai",
  selectedAgentMode: "gpt-5.4-mini",
  qualityMode: "balanced",
  agentEnabled: true,
  apiKeys: { groq: [], gemini: [], openai: [], anthropic: [], huggingface: [] },
};

describe("useAppInfoSecureBackupFlow behavior", () => {
  const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});

  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    (SecureStore as typeof SecureStore & { __resetMockStorage: () => void }).__resetMockStorage();
  });

  function renderFlow(applyImportedConfig = jest.fn(), activeRepo: string | null = null, setLinkedRepo = jest.fn()) {
    return renderHook(({ projectId }: { projectId: string }) =>
      useAppInfoSecureBackupFlow({
        config: baseConfig,
        projectId,
        applyImportedConfig,
        assertImportedConfigAllowed: jest.fn(),
        github: {
          activeRepo,
          activeBranch: null,
          recentRepos: [],
          replaceRecentRepos: jest.fn(),
          setLinkedRepo,
        },
      }), { initialProps: { projectId: "project-id" } },
    );
  }

  function approveImport(flow: ReturnType<typeof renderFlow>) {
    act(() => flow.result.current.handleImportSecureBackup());
    const buttons = alertSpy.mock.lastCall?.[2] ?? [];
    act(() => buttons.find((button) => button.text === "Weiter")?.onPress?.());
  }

  async function approveAndSubmit(flow: ReturnType<typeof renderFlow>) {
    approveImport(flow);
    await act(async () => flow.result.current.handleSubmitSecureBackupPassphrase("correct-horse"));
  }

  const importedSecrets: ReturnType<typeof createSecretBackupPayload> = {
    kind: "secret-snapshot",
    version: 1,
    exportDate: "2026-05-05T00:00:00.000Z",
    connections: { supabaseRaw: "", supabaseUrl: "https://new.example", supabaseAnonKey: "", easProjectId: "" },
    tokens: { githubToken: null, expoToken: null, workflowAdminKey: null, androidKeystoreExportAdminKey: null,
      legacyEdgeAdminKey: null, signingAdminKey: null },
    ciSecrets: {},
    github: { linkedRepo: null, linkedBranch: null, recentRepos: [] },
  };

  it("keeps current secrets and settings when a rollback credential cannot be read", async () => {
    await SecureStore.setItemAsync(TOKEN_KEYS.github, "existing-token");
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_URL, "https://old.example");
    (SecureStore.getItemAsync as jest.Mock).mockRejectedValueOnce(new Error("SecureStore temporarily unavailable"));
    importEncryptedScopedBackup.mockResolvedValueOnce({ data: importedSecrets, exportDate: importedSecrets.exportDate });

    await approveAndSubmit(renderFlow());

    expect(await SecureStore.getItemAsync(TOKEN_KEYS.github)).toBe("existing-token");
    expect(await AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL)).toBe("https://old.example");
    expect(alertSpy).toHaveBeenLastCalledWith("Fehler beim gesicherten Backup", expect.any(String));
  });

  it("restores credentials, EAS target, and derived status when AI configuration persistence fails", async () => {
    await SecureStore.setItemAsync(TOKEN_KEYS.github, "existing-token");
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_URL, "https://old.example");
    await AsyncStorage.setItem(STORAGE_KEYS.CONN_GITHUB_OK, "true");
    const originalTarget = "b0be1e1d-15c6-4e0c-918b-d1eaad5f4b95";
    await persistScopedEasProjectId({ repoFullName: "owner/other", projectId: originalTarget });
    const nextSecrets = {
      ...importedSecrets,
      connections: { ...importedSecrets.connections, easProjectId: "a8de4e98-4d80-40b4-ab45-f4c72cc9b21f" },
      github: { ...importedSecrets.github, linkedRepo: "owner/other" },
    };
    const applyConfig = jest.fn().mockRejectedValueOnce(new Error("AI storage unavailable"));
    importEncryptedScopedBackup.mockResolvedValueOnce({
      exportDate: importedSecrets.exportDate,
      data: { kind: "config-secret-snapshot", version: 1, aiConfig: { ...baseConfig, agentEnabled: false }, secrets: nextSecrets },
    });

    await approveAndSubmit(renderFlow(applyConfig, "owner/original"));

    expect(await SecureStore.getItemAsync(TOKEN_KEYS.github)).toBe("existing-token");
    expect(await AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL)).toBe("https://old.example");
    expect(await AsyncStorage.getItem(STORAGE_KEYS.CONN_GITHUB_OK)).toBe("true");
    expect(await readScopedEasProjectId("owner/other")).toBe(originalTarget);
    expect(applyConfig).toHaveBeenLastCalledWith(baseConfig);
    expect(alertSpy).toHaveBeenLastCalledWith("Fehler beim gesicherten Backup", expect.any(String));
  });

  it("waits for started connection writes before attempting the next write and rollback", async () => {
    const setItem = AsyncStorage.setItem as jest.Mock;
    const setOriginal = setItem.getMockImplementation()!;
    const previousRaw = "old-value";
    const previousUrl = "https://old.example";
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_RAW, previousRaw);
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_URL, previousUrl);
    setItem.mockClear();
    let releaseRawWrite!: () => void;
    const rawWrite = new Promise<void>((resolve) => { releaseRawWrite = resolve; });
    let holdRawWrite = true;
    setItem.mockImplementation(async (key: string, value: string) => {
      if (key === STORAGE_KEYS.SUPABASE_RAW && holdRawWrite) {
        holdRawWrite = false;
        await rawWrite;
      }
      if (key === STORAGE_KEYS.SUPABASE_URL && value === importedSecrets.connections.supabaseUrl) {
        throw new Error("connection URL write failed");
      }
      return setOriginal(key, value);
    });
    importEncryptedScopedBackup.mockResolvedValueOnce({ data: importedSecrets, exportDate: importedSecrets.exportDate });
    const flow = renderFlow();
    approveImport(flow);

    let submission!: Promise<void>;
    act(() => { submission = flow.result.current.handleSubmitSecureBackupPassphrase("correct-horse"); });
    try {
      await waitFor(() => expect(holdRawWrite).toBe(false));
      expect(setItem).not.toHaveBeenCalledWith(STORAGE_KEYS.SUPABASE_URL, importedSecrets.connections.supabaseUrl);
    } finally {
      await act(async () => {
        releaseRawWrite();
        await submission;
      });
      setItem.mockImplementation(setOriginal);
    }

    expect(await AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_RAW)).toBe(previousRaw);
    expect(await AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL)).toBe(previousUrl);
  });

  it("restores global settings after a project switch without changing the new project's repository", async () => {
    await SecureStore.setItemAsync(TOKEN_KEYS.github, "original-token");
    const previousUrl = "https://old.example";
    await AsyncStorage.setItem(STORAGE_KEYS.SUPABASE_URL, previousUrl);
    const setItem = AsyncStorage.setItem as jest.Mock;
    const setOriginal = setItem.getMockImplementation()!;
    let releaseWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let importUrlWritten = false;
    setItem.mockImplementation(async (key: string, value: string) => {
      await setOriginal(key, value);
      if (key === STORAGE_KEYS.SUPABASE_URL && value === importedSecrets.connections.supabaseUrl) {
        importUrlWritten = true;
        await pendingWrite;
      }
    });
    importEncryptedScopedBackup.mockResolvedValueOnce({
      data: { ...importedSecrets, github: { ...importedSecrets.github, linkedRepo: "owner/imported" } },
      exportDate: importedSecrets.exportDate,
    });
    let activeProjectId = "project-id";
    let activeRepo = "owner/original";
    const setLinkedRepo = jest.fn(async (repo: string, _branch: string, expectedId: string, skipIfChanged: boolean) => {
      if (expectedId !== activeProjectId) {
        if (skipIfChanged) return;
        throw new Error("Projekt gewechselt");
      }
      activeRepo = repo;
    });
    const flow = renderFlow(jest.fn(), activeRepo, setLinkedRepo);
    approveImport(flow);
    let submission!: Promise<void>;
    act(() => { submission = flow.result.current.handleSubmitSecureBackupPassphrase("correct-horse"); });
    try {
      await waitFor(() => expect(importUrlWritten).toBe(true));
      activeProjectId = "new-project";
      activeRepo = "owner/new-project";
      flow.rerender({ projectId: activeProjectId });
    } finally {
      await act(async () => {
        releaseWrite();
        await submission;
      });
      setItem.mockImplementation(setOriginal);
    }
    expect(await SecureStore.getItemAsync(TOKEN_KEYS.github)).toBe("original-token");
    expect(await AsyncStorage.getItem(STORAGE_KEYS.SUPABASE_URL)).toBe(previousUrl);
    expect(await AsyncStorage.getItem("secure_backup_import_recoverable_journal_v1")).toBeNull();
    expect(activeRepo).toBe("owner/new-project");
  });

  it("retains secure recovery data until the journal has been removed and retries recovery", async () => {
    const journalKey = "secure_backup_import_recoverable_journal_v1";
    const rollbackSecrets = createSecretBackupPayload({
      ...importedSecrets,
      tokens: { ...importedSecrets.tokens, githubToken: "previous-token" },
    });
    await persistSecureBackupImportRollbackSnapshot({ secrets: rollbackSecrets, derivedStatus: { entries: [] } });
    await AsyncStorage.setItem(journalKey, JSON.stringify({
      version: 1,
      flow: "secure_backup_import",
      stage: "applying",
      snapshot: { secureRollbackSnapshotStored: true, derivedStatus: { entries: [] } },
    }));
    const removeItem = AsyncStorage.removeItem as jest.Mock;
    const removeOriginal = removeItem.getMockImplementation()!;
    removeItem.mockImplementation((key: string) =>
      key === journalKey ? Promise.reject(new Error("journal removal failed")) : removeOriginal(key),
    );
    const flow = renderFlow();
    try {
      await approveAndSubmit(flow);
      expect(await SecureStore.getItemAsync(SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY)).not.toBeNull();
      expect(await AsyncStorage.getItem(journalKey)).not.toBeNull();
      expect(importEncryptedScopedBackup).not.toHaveBeenCalled();
    } finally {
      removeItem.mockImplementation(removeOriginal);
    }

    await act(async () => flow.result.current.handleSubmitSecureBackupPassphrase("correct-horse"));
    expect(await SecureStore.getItemAsync(TOKEN_KEYS.github)).toBe("previous-token");
    expect(await AsyncStorage.getItem(journalKey)).toBeNull();
    expect(await SecureStore.getItemAsync(SECURE_BACKUP_IMPORT_ROLLBACK_SNAPSHOT_KEY)).toBeNull();
    expect(importEncryptedScopedBackup).not.toHaveBeenCalled();
  });

  it("shows provider-unavailable error on export failure", async () => {
    exportEncryptedScopedBackup.mockRejectedValueOnce(
      new Error("Gesichertes Backup ist auf diesem Gerät nicht verfügbar: Crypto-Provider fehlt."),
    );

    const { result } = renderFlow();

    await act(async () => {
      result.current.handleExportSecretsBackup();
    });

    await act(async () => {
      await result.current.handleSubmitSecureBackupPassphrase("correct-horse");
    });

    expect(alertSpy).toHaveBeenCalledWith(
      "Fehler beim gesicherten Backup",
      expect.stringContaining("Crypto-Provider fehlt"),
    );
  });

  it("shows wrong-passphrase and corrupted-file messages on import failure", async () => {
    const { result } = renderFlow();

    importEncryptedScopedBackup.mockRejectedValueOnce(
      new Error("Backup konnte nicht entschlüsselt werden. Passphrase prüfen."),
    );

    await act(async () => {
      result.current.handleImportSecureBackup();
    });

    const confirmCall = alertSpy.mock.calls.find((call) => String(call[0]).includes("Gesichertes Backup importieren"));
    const confirmButtons = (confirmCall?.[2] ?? []) as Array<{ text?: string; onPress?: () => void }>;
    const continueButton = confirmButtons.find((button) => button.text === "Weiter");
    expect(continueButton?.onPress).toBeDefined();

    await act(async () => {
      continueButton?.onPress?.();
    });

    await act(async () => {
      await result.current.handleSubmitSecureBackupPassphrase("wrong-passphrase");
    });

    expect(alertSpy.mock.calls.some((call) => call[0] === "Fehler beim gesicherten Backup"
      && call[1] === "Backup konnte nicht entschlüsselt werden. Passphrase prüfen.")).toBe(true);

    importEncryptedScopedBackup.mockRejectedValueOnce(
      new Error("Backup-Datei ist beschädigt oder kein gültiges JSON."),
    );

    await act(async () => {
      result.current.handleImportSecureBackup();
    });
    const confirmCall2 = [...alertSpy.mock.calls].reverse().find((call) => String(call[0]).includes("Gesichertes Backup importieren"));
    const confirmButtons2 = (confirmCall2?.[2] ?? []) as Array<{ text?: string; onPress?: () => void }>;
    const continueButton2 = confirmButtons2.find((button) => button.text === "Weiter");

    await act(async () => {
      continueButton2?.onPress?.();
    });

    await act(async () => {
      await result.current.handleSubmitSecureBackupPassphrase("wrong-passphrase");
    });

    expect(alertSpy.mock.calls.some((call) => call[0] === "Fehler beim gesicherten Backup"
      && call[1] === "Backup-Datei ist beschädigt oder kein gültiges JSON.")).toBe(true);
  });

  it("shows success alert on secure export", async () => {
    exportEncryptedScopedBackup.mockResolvedValueOnce({ fileName: "k1w1-secure-backup.json" });
    const { result } = renderFlow();

    await act(async () => {
      result.current.handleExportSecretsBackup();
    });

    await act(async () => {
      await result.current.handleSubmitSecureBackupPassphrase("correct-horse");
    });

    expect(alertSpy.mock.calls.some((call) => call[0] === "✅ Export erfolgreich"
      && String(call[1]).includes("wurde verschlüsselt"))).toBe(true);
  });

  it("shows success alert on secure import", async () => {
    importEncryptedScopedBackup.mockResolvedValueOnce({
      exportDate: "2026-05-05T00:00:00.000Z",
      needsCryptoUpgrade: false,
      data: {
        kind: "secret-snapshot",
        version: 1,
        exportDate: "2026-05-05T00:00:00.000Z",
        connections: {
          supabaseRaw: "https://example.supabase.co\nANON=abc",
          supabaseUrl: "https://example.supabase.co",
          supabaseAnonKey: "sb-anon",
          easProjectId: "project-123",
        },
        tokens: {
          githubToken: null,
          expoToken: null,
          workflowAdminKey: null,
          androidKeystoreExportAdminKey: null,
          legacyEdgeAdminKey: null,
          signingAdminKey: null,
          signingMasterKey: null,
        },
        ciSecrets: {},
        github: { linkedRepo: null, linkedBranch: null, recentRepos: [] },
      },
    });

    const { result } = renderFlow();

    await act(async () => {
      result.current.handleImportSecureBackup();
    });

    const confirmCall = [...alertSpy.mock.calls].reverse().find((call) => String(call[0]).includes("Gesichertes Backup importieren"));
    const confirmButtons = (confirmCall?.[2] ?? []) as Array<{ text?: string; onPress?: () => void }>;
    const continueButton = confirmButtons.find((button) => button.text === "Weiter");

    await act(async () => {
      continueButton?.onPress?.();
    });

    await act(async () => {
      await result.current.handleSubmitSecureBackupPassphrase("correct-horse");
    });

    expect(alertSpy.mock.calls.some((call) => call[0] === "✅ Import erfolgreich"
      && String(call[1]).includes("Gesichertes Backup wurde importiert."))).toBe(true);
  });

});
