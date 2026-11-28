import { useCallback } from "react";
import { Alert } from "react-native";

import { rebasePendingChangeOnLatest } from "../../lib/chatFlowStateGuards";
import { logger } from "../../lib/logger";
import type { LastPreviewMeta, PreferredPreviewMode, ProjectFile, TemplateId } from "../../shared/types/project";
import { isBlockedRawPath, normalizePath, validateFileContent, validateFilePath } from "../../lib/validators";
import { materializeProjectFiles } from "../../lib/projectMaterializer";
import { applyProjectFileUpdates } from "../../project/domain/projectFileMutations";
import { normalizeProjectSlug, removeProjectFilesByPaths } from "../projectContextHelpers";
import { resolveLinkedBranchForRepoSelection } from "../projectContextStateHelpers";
import type { ApplyChatProjectChange, ProjectFileCommandsInput, ReplaceProjectFiles, UpdateProjectFiles } from "./projectContext.contracts";
import type { FileCommandResult } from "./projectContext.contracts";

const fileCommandResult = (
  status: FileCommandResult["status"],
  reason?: string,
): FileCommandResult => ({
  status,
  changed: status === "success",
  reason,
});

export function useProjectFileCommands({ updateProject }: ProjectFileCommandsInput) {
  const sanitizeFiles = useCallback((files: ProjectFile[], strict = false): ProjectFile[] => {
    const sanitized: ProjectFile[] = [];
    const seen = new Set<string>();
    for (const candidate of files) {
      const pathValidation = validateFilePath(candidate.path);
      if (!pathValidation.valid) {
        if (strict) throw new Error(`Ungültige Projektdatei: ${candidate.path}`);
        logger.warn("[ProjectContext] Ungültige Projektdatei beim Bulk-Update übersprungen", {
          path: candidate.path,
          errors: pathValidation.errors,
        });
        continue;
      }
      const normalizedPath = pathValidation.normalized || candidate.path;
      if (seen.has(normalizedPath)) throw new Error(`Doppelter Projektpfad: ${normalizedPath}`);
      seen.add(normalizedPath);
      const contentValidation = validateFileContent(candidate.content);
      if (!contentValidation.valid) {
        throw new Error(
          `Ungültiger Dateiinhalt (${normalizedPath}): ${contentValidation.error || "Datei ist zu groß"}`,
        );
      }
      sanitized.push({ path: normalizedPath, content: candidate.content });
    }
    return sanitized;
  }, []);

  const updateProjectFiles = useCallback<UpdateProjectFiles>(
    async (files, newName, guard) => {
      const sanitizedUpdates = sanitizeFiles(files, Boolean(guard));

      if (!sanitizedUpdates.length && !newName) return;
      await updateProject((prev) => {
        if (guard && !guard(prev)) throw new Error("Datei oder Projekt wurde inzwischen geändert.");
        return applyProjectFileUpdates(prev, sanitizedUpdates, newName);
      }, { durable: true });
    },
    [sanitizeFiles, updateProject],
  );

  const replaceProjectFiles = useCallback<ReplaceProjectFiles>(
    async (files, guard) => {
      const sanitizedFiles = sanitizeFiles(files, true);
      await updateProject((prev) => {
        if (guard && !guard(prev)) throw new Error("Projektstand hat sich inzwischen geändert.");
        return { ...prev, files: sanitizedFiles };
      }, { durable: true });
      logger.info(`🧱 Dateien atomar ersetzt: ${sanitizedFiles.length} gesamt`);
    },
    [sanitizeFiles, updateProject],
  );

  const applyChatProjectChange = useCallback<ApplyChatProjectChange>(async (projectId, pending) => {
    if (!projectId || !pending.baseFileContents) throw new Error("Der KI-Vorschlag hat keinen gültigen Projektbezug.");
    let result: ReturnType<typeof rebasePendingChangeOnLatest> | undefined;
    await updateProject((prev) => {
      if (prev.id !== projectId) throw new Error("Der KI-Vorschlag gehört zu einem anderen Projekt.");
      result = rebasePendingChangeOnLatest(prev.files, pending);
      const { files, created, updated, deleted, renamed, errors } = result.applyResult;
      if (created.length + updated.length + (deleted?.length ?? 0) + (renamed?.length ?? 0) === 0) {
        throw new Error(errors?.join("\n") || "Der KI-Vorschlag hat keine anwendbaren Dateiänderungen.");
      }
      return { ...prev, files };
    }, { durable: true });
    if (!result) throw new Error("Der KI-Vorschlag konnte nicht angewendet werden.");
    return result;
  }, [updateProject]);

  const createFile = useCallback(
    async (path: string, content: string) => {
      const pathValidation = validateFilePath(path);
      if (!pathValidation.valid) {
        Alert.alert("Ungültiger Dateipfad", pathValidation.errors.join("\n"));
        return fileCommandResult("rejected", "invalid_path");
      }

      const contentValidation = validateFileContent(content);
      if (!contentValidation.valid) {
        Alert.alert(
          "Ungültiger Dateiinhalt",
          contentValidation.error || "Datei ist zu groß",
        );
        return fileCommandResult("rejected", "invalid_content");
      }

      const validPath = pathValidation.normalized || path;

      let changed = false;
      await updateProject((prev) => {
        if (prev.files.some((f) => normalizePath(f.path) === validPath)) {
          Alert.alert(
            "Fehler",
            "Eine Datei mit diesem Pfad existiert bereits.",
          );
          return prev;
        }
        changed = true;
        return {
          ...prev,
          files: [...prev.files, { path: validPath, content }],
        };
      }, { durable: true });
      return changed
        ? fileCommandResult("success")
        : fileCommandResult("noop", "path_exists");
    },
    [updateProject],
  );

  const deleteFile = useCallback(
    async (path: string) => {
      const normalizedPath = normalizePath(path);
      if (!normalizedPath) return fileCommandResult("rejected", "empty_path");
      if (isBlockedRawPath(path)) return fileCommandResult("rejected", "invalid_path");
      let changed = false;
      await updateProject((prev) => ({
        ...prev,
        files: (() => {
          const next = removeProjectFilesByPaths(prev.files, [normalizedPath]);
          changed = next.length !== prev.files.length;
          return next;
        })(),
      }), { durable: true });
      return changed
        ? fileCommandResult("success")
        : fileCommandResult("noop", "not_found");
    },
    [updateProject],
  );

  const deleteFiles = useCallback(
    async (paths: string[]) => {
      if (paths.some(isBlockedRawPath)) return fileCommandResult("rejected", "invalid_path");
      const normalizedPaths = paths
        .map(normalizePath)
        .filter((path) => path.length > 0);
      if (!normalizedPaths.length) return fileCommandResult("rejected", "empty_paths");

      let changed = false;
      await updateProject((prev) => ({
        ...prev,
        files: (() => {
          const next = removeProjectFilesByPaths(prev.files, normalizedPaths);
          changed = next.length !== prev.files.length;
          return next;
        })(),
      }), { durable: true });
      return changed
        ? fileCommandResult("success")
        : fileCommandResult("noop", "not_found");
    },
    [updateProject],
  );

  const renameFile = useCallback(
    async (oldPath: string, newPath: string) => {
      const normalizedOldPath = normalizePath(oldPath);
      if (!normalizedOldPath) {
        Alert.alert("Ungültiger Dateipfad", "Der aktuelle Dateipfad ist leer.");
        return fileCommandResult("rejected", "empty_old_path");
      }
      if (isBlockedRawPath(oldPath)) return fileCommandResult("rejected", "invalid_old_path");
      const pathValidation = validateFilePath(newPath);
      if (!pathValidation.valid) {
        Alert.alert("Ungültiger Dateipfad", pathValidation.errors.join("\n"));
        return fileCommandResult("rejected", "invalid_path");
      }

      const validNewPath = pathValidation.normalized || newPath;

      let changed = false;
      await updateProject((prev) => {
        if (prev.files.some((f) => normalizePath(f.path) === validNewPath)) {
          Alert.alert(
            "Fehler",
            "Eine Datei mit dem neuen Pfad existiert bereits.",
          );
          return prev;
        }
        if (!prev.files.some((f) => normalizePath(f.path) === normalizedOldPath)) {
          Alert.alert(
            "Fehler",
            "Die Quelldatei wurde nicht gefunden.",
          );
          return prev;
        }
        changed = true;
        return {
          ...prev,
          files: prev.files.map((f) =>
            normalizePath(f.path) === normalizedOldPath ? { ...f, path: validNewPath } : f,
          ),
        };
      }, { durable: true });
      return changed
        ? fileCommandResult("success")
        : fileCommandResult("noop", "missing_source_or_conflict");
    },
    [updateProject],
  );

  const setProjectName = useCallback(async (newName: string) => {
    await updateProject((prev) => {
      const slug = normalizeProjectSlug(newName);
      return {
        ...prev,
        name: newName,
        slug,
        files: materializeProjectFiles(prev.files, {
          name: newName,
          slug,
          packageName: prev.packageName,
          updateMetadata: "name",
        }),
      };
    });
  }, [updateProject]);

  const setLastPreview = useCallback(async (preview: LastPreviewMeta | null) => {
    await updateProject((prev) => ({ ...prev, lastPreview: preview ?? null }));
  }, [updateProject]);

  const setPackageName = useCallback(async (packageName: string) => {
    await updateProject((prev) => ({
      ...prev,
      packageName,
      files: materializeProjectFiles(prev.files, {
        name: prev.name,
        slug: prev.slug ?? prev.name,
        packageName,
        updateMetadata: "package",
      }),
    }));
  }, [updateProject]);

  const setLinkedRepo = useCallback(
    async (repo: string | null, branch?: string | null, options?: { durable?: boolean; expectedProjectId?: string; skipIfProjectChanged?: boolean }) => {
      await updateProject((prev) => {
        if (options?.expectedProjectId !== undefined && prev.id !== options.expectedProjectId) {
          if (options.skipIfProjectChanged) return prev;
          throw new Error("Das aktive Projekt wurde während der Repository-Änderung gewechselt.");
        }
        const linkedBranch = resolveLinkedBranchForRepoSelection({
          previousRepo: prev.linkedRepo,
          nextRepo: repo,
          previousBranch: prev.linkedBranch,
          nextBranch: branch,
        });
        if (prev.linkedRepo === repo && prev.linkedBranch === linkedBranch) return prev;
        return { ...prev, linkedRepo: repo, linkedBranch };
      }, options);
      logger.info(
        `🔗 Projekt verknüpft mit: ${repo ?? "–"} (Branch: ${branch ?? "–"})`,
      );
    },
    [updateProject],
  );

  const setTemplateId = useCallback(async (templateId: TemplateId) => {
    if (!templateId) return;
    await updateProject((prev) => ({ ...prev, templateId }));
    logger.info(`🧩 Template gespeichert: ${templateId}`);
  }, [updateProject]);

  const setAdvancedTemplatePickerEnabled = useCallback(async (enabled: boolean) => {
    await updateProject((prev) => ({
      ...prev,
      advancedTemplatePickerEnabled: enabled,
    }));
  }, [updateProject]);

  const setPreferredBuildProfile = useCallback(
    async (profile: "development" | "preview" | "production") => {
      await updateProject((prev) => ({
        ...prev,
        preferredBuildProfile: profile,
      }));
      logger.info(`⚙️ Preferred Build-Profile gespeichert: ${profile}`);
    },
    [updateProject],
  );

  const setPreferredPreviewMode = useCallback(
    async (mode: PreferredPreviewMode) => {
      await updateProject((prev) => ({
        ...prev,
        preferredPreviewMode: mode,
      }));
      logger.info(`🖥️ Preferred Preview-Mode gespeichert: ${mode}`);
    },
    [updateProject],
  );

  return {
    updateProjectFiles,
    replaceProjectFiles,
    applyChatProjectChange,
    createFile,
    deleteFile,
    deleteFiles,
    renameFile,
    setProjectName,
    setLastPreview,
    setPackageName,
    setLinkedRepo,
    setTemplateId,
    setAdvancedTemplatePickerEnabled,
    setPreferredBuildProfile,
    setPreferredPreviewMode,
  };
}
