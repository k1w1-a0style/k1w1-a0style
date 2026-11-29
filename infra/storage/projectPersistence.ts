// infra/storage/projectPersistence.ts
// REFACTORED: helpers → persistenceHelpers.ts

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ProjectData } from "../../shared/types/project";
import type { ChatMessage } from "../../shared/types/chat";
import * as FileSystem from 'expo-file-system/legacy';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { v4 as uuidv4 } from 'uuid';
import { materializeProjectFiles } from "../../lib/projectMaterializer";
import { loadChatHistorySettings } from "../../lib/chatPrivacySettings";
import { containsArchiveCredential } from "../../lib/secretRedaction";

// ✅ Phase 1 Step 3: normalizePath aus lib/validators statt utils/chatValidation
import { normalizePath, Validators, validateZipImport } from '../../lib/validators';

import { zip, unzip } from 'react-native-zip-archive';
import { logger } from "../../lib/logger";
import { inspectZipArchiveFromUri } from "./zipInspection";
import {
  deserializeProjectStoragePayload,
  encryptProjectStoragePayload,
  looksLikeEncryptedProjectStoragePayload,
  ProjectStorageKeyError,
  getEncryptedProjectStorageBytes,
} from "./projectStorageCrypto";

import {
  PROJECT_STORAGE_KEY, CACHE_DIR,
  isBinaryFilePath, stripBase64Prefix, trimChatHistory,
  ensureChatHistoryHasIds,
  readDirectoryRecursive,
  assertProjectStoragePayloadSafe,
  getUtf8ByteSize,
  PROJECT_STORAGE_HARD_LIMIT_BYTES,
} from "./persistenceHelpers";
import {
  ProjectStorageReadError,
  pruneProjectChunks,
  readProjectPayload,
  writeProjectPayload,
} from "./projectStorageGenerations";

let pendingStorageOperation: Promise<unknown> = Promise.resolve();

function withProjectStorage<T>(operation: () => Promise<T>): Promise<T> {
  const pending = pendingStorageOperation.then(operation);
  pendingStorageOperation = pending.catch(() => undefined);
  return pending;
}

async function persistProject(project: ProjectData, requireExistingKey: boolean): Promise<void> {
  const { persist: persistChat, retention } = await loadChatHistorySettings();
  const projectToSave: ProjectData = {
    ...project,
    chatHistory: persistChat ? trimChatHistory(project.chatHistory ?? [], retention) : [],
  };
  delete projectToSave.messages;
  const serialized = JSON.stringify(projectToSave);
  const cleartext = assertProjectStoragePayloadSafe(serialized);
  const encrypted = await encryptProjectStoragePayload(serialized, { requireExistingKey });
  const ciphertext = assertProjectStoragePayloadSafe(encrypted);
  await writeProjectPayload(encrypted);

  if (cleartext.nearLimit || ciphertext.nearLimit) {
    logger.warn("[projectStorage] Projektzustand nahe Storage-Limit gespeichert", {
      plaintextBytes: cleartext.bytes,
      persistedBytes: ciphertext.bytes,
    });
  }
}

export const saveProjectToStorage = (project: ProjectData, options?: { replace?: boolean; recover?: boolean }): Promise<void> =>
  withProjectStorage(async () => {
    try {
      // Keep every active chunk until the new manifest has been committed. Unknown
      // roots may only be replaced by an explicit import or reset.
      const previous = await readProjectPayload().catch((error: unknown) => {
        if (!options?.recover || !(error instanceof ProjectStorageReadError) || error.code !== "corrupt") throw error;
        return null;
      });
      if (previous?.payload != null && !options?.recover) {
        const { projectString } = await deserializeProjectStoragePayload(previous.payload);
        const active = parseProject(projectString);
        if (!options?.replace && active.id && project.id && active.id !== project.id) {
          throw new Error("Das zu speichernde Projekt ist nicht mehr aktiv.");
        }
        if (!options?.replace && Date.parse(active.lastModified) > Date.parse(project.lastModified)) {
          throw new Error("Ein neuerer Stand ist bereits gespeichert.");
        }
      }
      if (previous) await pruneProjectChunks(previous.activeKeys);
      const encrypted = previous?.payload != null && looksLikeEncryptedProjectStoragePayload(previous.payload);
      await persistProject(project, encrypted);
    } catch (error) {
      logger.error("[projectStorage] Fehler beim Speichern", { err: error });
      const reason = error instanceof Error ? error.message : "Unbekannter Speicherfehler";
      throw new Error(`Projekt konnte nicht gespeichert werden: ${reason}`);
    }
  });

function parseProject(projectString: string): ProjectData & { messages?: ChatMessage[] } {
  const project = JSON.parse(projectString);
  if (
    !project || typeof project !== "object" || Array.isArray(project) ||
    typeof project.name !== "string" ||
    (project.files != null && (!Array.isArray(project.files) || project.files.some(
      (file: unknown) => !file || typeof file !== "object" || !("path" in file) || !("content" in file) ||
        typeof file.path !== "string" || typeof file.content !== "string",
    )))
  ) {
    throw new Error("Ungültiges Projektformat.");
  }

  project.files ??= [];
  return project;
}

function decodeProject(projectString: string) {
  const project = parseProject(projectString);
  project.chatHistory = ensureChatHistoryHasIds(project.chatHistory ?? project.messages ?? []);
  return project;
}

export const loadProjectFromStorage = (): Promise<ProjectData | null> => withProjectStorage(async () => {
  let persisted: Awaited<ReturnType<typeof readProjectPayload>>;
  try {
    persisted = await readProjectPayload();
  } catch (error) {
    if (error instanceof ProjectStorageReadError) throw error;
    throw new ProjectStorageReadError("unreadable", "Gespeicherter Projektstand konnte nicht gelesen werden.");
  }
  if (persisted.payload === null) {
    await pruneProjectChunks([]);
    return null;
  }

  const encrypted = looksLikeEncryptedProjectStoragePayload(persisted.payload);
  let project: ProjectData;
  try {
    const { projectString } = await deserializeProjectStoragePayload(persisted.payload);
    project = decodeProject(projectString);
  } catch (error) {
    if (error instanceof ProjectStorageKeyError) {
      throw new ProjectStorageReadError("key-unavailable", `Verschluesseltes Projekt konnte nicht entschluesselt werden. ${error.message}`);
    }
    throw new ProjectStorageReadError("corrupt", encrypted
      ? "Verschluesseltes Projekt konnte nicht entschluesselt werden. Bitte Daten wiederherstellen."
      : "Gespeicherter unverschluesselter Projektstand ist beschaedigt oder unlesbar.");
  }

  const missingIdentity = typeof project.id !== "string" || !project.id.trim();
  if (missingIdentity) project.id = uuidv4();
  await pruneProjectChunks(persisted.activeKeys);
  try {
    const { persist, retention } = await loadChatHistorySettings();
    project.chatHistory = persist ? trimChatHistory(project.chatHistory, retention) : [];
    if (!encrypted || missingIdentity) await persistProject(project, encrypted);
  } catch {
    // Leave a readable legacy record active if the migration or privacy setting read fails.
    if (!encrypted || missingIdentity) logger.warn("[projectStorage] Migration des Altbestands ausstehend.");
  }
  return project;
});

export const clearProjectFromStorage = (): Promise<void> => withProjectStorage(async () => {
  await AsyncStorage.removeItem(PROJECT_STORAGE_KEY);
  await pruneProjectChunks([]);
});

export const scrubChatHistoryFromStoredProject = (): Promise<void> => withProjectStorage(async () => {
  const { payload, activeKeys } = await readProjectPayload();
  if (payload === null) return;

  const { projectString, migratedFromPlaintext } = await deserializeProjectStoragePayload(payload);
  const project = decodeProject(projectString);
  project.chatHistory = [];
  delete project.messages;
  await pruneProjectChunks(activeKeys);
  const encrypted = await encryptProjectStoragePayload(JSON.stringify(project), { requireExistingKey: !migratedFromPlaintext });
  assertProjectStoragePayloadSafe(encrypted);
  await writeProjectPayload(encrypted);
});

// === ECHTE ZIP-FUNKTIONEN ===
export const exportProjectAsZipFile = async (
  project: ProjectData,
): Promise<{
  projectName: string;
  fileCount: number;
  skippedFileCount: number;
  messageCount: number;
}> => {
  const projectName = project.name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 100) || 'projekt';
  const operationDir = CACHE_DIR + `export-${uuidv4()}/`;
  const exportRootPath = operationDir + 'files/';
  const zipPath = operationDir + `${projectName}.zip`;
  const paths = new Set<string>();
  let exported = 0;
  let skipped = 0;

  const resolveCanonicalExportWritePath = (rawPath: string): { normalizedPath: string; writePath: string } => {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new Error('ZIP-Exportpfad ist leer oder ungültig');
    }

    const trimmedRawPath = rawPath.trim();
    const normalizedPath = normalizePath(trimmedRawPath);
    const pathSegments = normalizedPath.split('/');

    const hasInvalidSegments =
      normalizedPath.length === 0 ||
      pathSegments.some((segment) => segment.length === 0 || segment === '.' || segment === '..');
    const hasAbsoluteOrRootedPrefix =
      trimmedRawPath.startsWith('/') ||
      trimmedRawPath.startsWith('\\') ||
      trimmedRawPath.startsWith('file://') ||
      /^[a-zA-Z]:/.test(trimmedRawPath) ||
      trimmedRawPath.startsWith('\\\\');

    if (hasInvalidSegments || hasAbsoluteOrRootedPrefix || normalizedPath.includes('\0') || pathSegments.some((segment) => /[%?#]/.test(segment))) {
      throw new Error(`Unsicherer ZIP-Exportpfad erkannt: ${rawPath}`);
    }

    return {
      normalizedPath,
      writePath: `${exportRootPath}${normalizedPath}`,
    };
  };
  for (const rawFile of project.files ?? []) {
    const { normalizedPath } = resolveCanonicalExportWritePath(String(rawFile?.path ?? ''));
    if (paths.has(normalizedPath)) throw new Error(`Doppelter ZIP-Exportpfad: ${normalizedPath}`);
    paths.add(normalizedPath);
  }
  const projectFiles = materializeProjectFiles(project.files, { name: project.name, slug: project.slug ?? project.name, packageName: project.packageName });

  try {
    await FileSystem.makeDirectoryAsync(exportRootPath, { intermediates: true });

    for (const file of projectFiles) {
      const contentString =
        typeof file.content === 'string' ? file.content : JSON.stringify(file.content, null, 2);
      const { normalizedPath, writePath } = resolveCanonicalExportWritePath(file.path);

      if (containsArchiveCredential(normalizedPath, contentString)) {
        skipped += 1;
        continue;
      }

      const dirName = writePath.substring(0, writePath.lastIndexOf('/'));

      if (dirName && dirName !== exportRootPath.slice(0, -1)) {
        await FileSystem.makeDirectoryAsync(dirName, { intermediates: true });
      }

      const isBinary = isBinaryFilePath(normalizedPath);
      const hasBase64 = typeof contentString === "string" && contentString.startsWith("base64:");

      if (isBinary && hasBase64) {
        await FileSystem.writeAsStringAsync(writePath, stripBase64Prefix(contentString), {
          encoding: FileSystem.EncodingType.Base64,
        });
      } else {
        await FileSystem.writeAsStringAsync(writePath, contentString, {
          encoding: FileSystem.EncodingType.UTF8,
        });
      }
      exported += 1;
    }
    if (!exported) throw new Error("Keine exportierbaren Dateien gefunden. Zugangsdaten wurden ausgeschlossen.");

    const resultPath = await zip(exportRootPath, zipPath);
    const shareableUri = resultPath.startsWith('file://') ? resultPath : `file://${resultPath}`;

    if (!(await Sharing.isAvailableAsync())) {
      throw new Error('Teilen ist auf diesem Gerät nicht verfügbar.');
    }

    await Sharing.shareAsync(shareableUri, {
      mimeType: 'application/zip',
      dialogTitle: `Projekt '${project.name}' exportieren`,
      UTI: 'com.pkware.zip-archive',
    });

    return {
      projectName: project.name || 'Unbenannt',
      fileCount: exported,
      skippedFileCount: skipped,
      messageCount: 0,
    };
  } catch (error: unknown) {
    logger.error("[projectStorage] Fehler beim ZIP-Export", { err: error });
    const errorMessage = error instanceof Error ? error.message : 'ZIP-Export fehlgeschlagen';
    throw new Error(errorMessage);
  } finally {
    await FileSystem.deleteAsync(operationDir, { idempotent: true }).catch(() => {
      logger.warn("[projectStorage] Temporärer ZIP-Export konnte nicht bereinigt werden.");
    });
  }
};

export const importProjectFromZipFile = async (): Promise<{
  project: ProjectData;
  fileCount: number;
  messageCount: number;
  metadata?: Record<string, unknown>;
}> => {
  const MAX_ZIP_ARCHIVE_BYTES = 25 * 1024 * 1024;
  const extractionDir = CACHE_DIR + `import-${uuidv4()}/`;
  let pickedCacheCopy: string | undefined;

  try {
    const result = await DocumentPicker.getDocumentAsync({
      type: 'application/zip',
      copyToCacheDirectory: true,
    });

    if (result.canceled || !result.assets?.[0]?.uri) {
      throw new Error('Import abgebrochen');
    }

    const zipAsset = result.assets[0];

    if (FileSystem.cacheDirectory && zipAsset.uri.startsWith(FileSystem.cacheDirectory + 'DocumentPicker/')) {
      pickedCacheCopy = zipAsset.uri;
    }
    const zipInfo = await FileSystem.getInfoAsync(zipAsset.uri);
    const zipSizeBytes = zipInfo.exists && !zipInfo.isDirectory ? zipInfo.size : 0;

    if (!Number.isFinite(zipSizeBytes) || zipSizeBytes <= 0) {
      throw new Error('ZIP-Datei ist leer oder Größe nicht lesbar');
    }

    if (zipSizeBytes > MAX_ZIP_ARCHIVE_BYTES) {
      throw new Error(
        `ZIP-Datei ist zu groß für den Import vor dem Entpacken (${(zipSizeBytes / (1024 * 1024)).toFixed(2)}MB > ${(MAX_ZIP_ARCHIVE_BYTES / (1024 * 1024)).toFixed(2)}MB)`,
      );
    }

    const archiveInspection = await inspectZipArchiveFromUri(zipAsset.uri, {
      maxEntries: Validators.constants.MAX_FILES_IN_ZIP,
      maxFileBytes: Validators.constants.MAX_FILE_SIZE_BYTES,
      maxTotalUncompressedBytes: PROJECT_STORAGE_HARD_LIMIT_BYTES,
    });

    if (!archiveInspection.valid) {
      const issuePreview = archiveInspection.issues
        .slice(0, 5)
        .map((issue) => `${issue.path}: ${issue.reason}`);
      throw new Error(
        [
          'ZIP-Metadatenprüfung vor dem Entpacken fehlgeschlagen:',
          ...archiveInspection.errors,
          ...(issuePreview.length > 0 ? ['Beispiele:', ...issuePreview] : []),
        ].join('\n'),
      );
    }

    await FileSystem.makeDirectoryAsync(extractionDir, { intermediates: true });
    await unzip(zipAsset.uri, extractionDir);

    const newFiles = await readDirectoryRecursive(extractionDir);
    if (newFiles.length === 0) throw new Error('ZIP enthält keine Dateien');

    // ✅ SICHERHEIT: Zusätzliche ZIP-Validierung
    logger.info('🔍 Validiere ZIP-Inhalte...');
    const zipValidation = validateZipImport(newFiles);

    if (!zipValidation.valid) {
      const invalidPreview = zipValidation.invalidFiles
        .slice(0, 5)
        .map((f: { path: string; reason: string }) => `${f.path}: ${f.reason}`);
      const errorMsg = [
        'ZIP-Validierung fehlgeschlagen (strikter Import, keine Teilübernahme):',
        ...zipValidation.errors,
        `Ungültige Dateien: ${zipValidation.invalidFiles.length}`,
        ...(invalidPreview.length > 0 ? ['Beispiele:', ...invalidPreview] : []),
      ].join('\n');

      logger.error("[projectStorage] ZIP import rejected by validator", {
        errors: zipValidation.errors,
        invalidFilesCount: zipValidation.invalidFiles.length,
      });
      throw new Error(errorMsg);
    }

    const expectedPaths = new Set(archiveInspection.entries.map((entry) => entry.path));
    for (const file of newFiles) {
      if (!expectedPaths.delete(file.path)) throw new Error("Entpackte Dateien stimmen nicht mit dem ZIP-Verzeichnis überein.");
    }
    if (expectedPaths.size) throw new Error("Das ZIP-Archiv wurde unvollständig entpackt.");
    const validatedFiles = zipValidation.validFiles;
    const newName = zipAsset.name.replace(/\.zip$/i, '') || 'Importiertes Projekt';

    const newProject: ProjectData = {
      id: uuidv4(),
      name: newName,
      files: validatedFiles,
      chatHistory: [],
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
    };

    if (getEncryptedProjectStorageBytes(getUtf8ByteSize(JSON.stringify(newProject))) > PROJECT_STORAGE_HARD_LIMIT_BYTES) {
      throw new Error("Das entpackte Projekt ist zu groß für die verschlüsselte Projektspeicherung.");
    }

    return {
      project: newProject,
      fileCount: validatedFiles.length,
      messageCount: 0,
    };
  } catch (error: unknown) {
    logger.error("[projectStorage] Fehler beim ZIP-Import", { err: error });

    if (error instanceof Error) {
      if (error.message.includes('Import abgebrochen')) {
        throw error;
      }
      throw new Error(error.message || 'ZIP-Import fehlgeschlagen');
    }

    throw new Error('ZIP-Import fehlgeschlagen');
  } finally {
    const cleanup = [extractionDir, ...(pickedCacheCopy ? [pickedCacheCopy] : [])];
    for (const uri of cleanup) {
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {
        logger.warn("[projectStorage] Temporärer ZIP-Import konnte nicht bereinigt werden.");
      });
    }
  }
};
