// components/CiLiteHeaderButton/hooks/useCiLitePatch.ts
// Handles: patch validation, application to project + auto-sync to GitHub.

import { useCallback, useRef, useState } from "react";
import { Alert } from "react-native";
import * as Clipboard from "expo-clipboard";

import { useProject } from "../../../contexts/ProjectContext";
import {
  applyRepoFilePatchAtomic,
  compareLocalFilesWithRepo,
  getBranchHeadSha,
} from "../../../infra/github/githubService";
import { normalizePreflightPatch } from "../../ciLite/ciLiteUtils";
import { validateFilePath } from "../../../lib/validators";
import { applyPatch } from "../../../lib/diagnostics/patchEngine";
import {
  checkPatchLimits,
  analyzePatchRisk,
  patchTouchedPaths,
} from "../../../lib/diagnostics/fixSafety";
import type { PreflightPatch } from "../../../lib/diagnostics/preflightTypes";
import type { ProjectData, ProjectFile } from "../../../shared/types/project";
import { computeProjectFilesSignature, markRepoSyncSignature } from "../../../lib/repoSyncOrchestration";
import { logger } from "../../../lib/logger";

interface UseCiLitePatchOpts {
  githubRepo: string;
  branch: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && typeof error.message === "string" && error.message.trim()) {
    return error.message;
  }
  if (isRecord(error) && typeof error.message === "string" && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function useCiLitePatch({ githubRepo, branch }: UseCiLitePatchOpts) {
  const { projectData, replaceProjectFiles } = useProject();
  const currentTarget = useRef({ projectData, githubRepo, branch });
  currentTarget.current = { projectData, githubRepo, branch };

  const [patchPanelOpen, setPatchPanelOpen] = useState(false);
  const [patchText, setPatchText] = useState<string>("{");
  const [patchBusy, setPatchBusy] = useState(false);
  const [patchInfo, setPatchInfo] = useState<string | null>(null);

  const pastePatchFromClipboard = useCallback(async () => {
    try {
      const t = await Clipboard.getStringAsync();
      if (!t) return;
      setPatchText(t);
      setPatchInfo(null);
      setPatchPanelOpen(true);
    } catch {
      // ignore
    }
  }, []);

  const validatePatchText = useCallback((): { patch: PreflightPatch; summary: string } => {
    const raw = patchText?.trim();
    if (!raw) throw new Error("Patch JSON ist leer.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      throw new Error(`JSON Parse Fehler: ${getErrorMessage(error, "invalid")}`);
    }

    const patch = normalizePreflightPatch(parsed);
    const touched = patchTouchedPaths(patch);
    const limits = checkPatchLimits(patch);
    const risk = analyzePatchRisk(patch);

    const parts: string[] = [];
    parts.push(`ops=${limits.magnitude.opCount}, files=${limits.magnitude.touchedCount}, chars=${limits.magnitude.charCount}`);
    if (touched.length)
      parts.push(`touched: ${touched.slice(0, 8).join(", ")}${touched.length > 8 ? ` (+${touched.length - 8})` : ""}`);
    if (risk.reasons.length) parts.push(`risk: ${risk.reasons.join(", ")}`);
    if (limits.hardFail) parts.push(`HARD-BLOCK: ${limits.reasons.join("; ")}`);
    else if (limits.softWarn) parts.push(`WARN: ${limits.reasons.join("; ")}`);

    return { patch, summary: parts.join("\n") };
  }, [patchText]);

  const validatePatchAndShow = useCallback(() => {
    try {
      setPatchInfo(validatePatchText().summary);
    } catch (error: unknown) {
      const msg = getErrorMessage(error, "Patch konnte nicht validiert werden.");
      setPatchInfo(msg);
      Alert.alert("Apply Patch", msg);
    }
  }, [validatePatchText]);

  const syncPatchToGitHub = useCallback(async (
    project: ProjectData,
    files: ProjectFile[],
    patch: PreflightPatch,
  ): Promise<string | null> => {
    if (!githubRepo || !githubRepo.includes("/")) return null;

    try {
      const [owner, repo] = githubRepo.split("/");
      const targetBranch = branch.trim();
      if (!targetBranch) throw new Error("Kein Branch verknüpft (Auto-Sync nach Patch).");

      const fileSignature = computeProjectFilesSignature(files);
      const assertContext = () => {
        const current = currentTarget.current;
        if (!current.projectData || current.projectData.id !== project.id ||
            current.githubRepo !== githubRepo || current.branch !== branch ||
            (current.projectData !== project && computeProjectFilesSignature(current.projectData.files) !== fileSignature)) {
          throw new Error("Projektstand oder GitHub-Auswahl hat sich seit dem Patch geändert.");
        }
      };

      const byPath = new Map(files.map((file) => [file.path, file]));
      const deletePaths = patch.delete ?? [];
      const upserts: ProjectFile[] = patchTouchedPaths(patch).flatMap((path) => {
        const file = byPath.get(path);
        return file && !deletePaths.includes(path) ? [file] : [];
      });
      const expectedHeadSha = await getBranchHeadSha(owner, repo, targetBranch);
      assertContext();
      const result = await applyRepoFilePatchAtomic(
        owner,
        repo,
        { upsert: upserts, delete: deletePaths },
        { branch: targetBranch, expectedHeadSha, message: "CI-Lite: apply patch", assertContext },
      );
      if (!result) return null;

      const comparison = await compareLocalFilesWithRepo({
        owner, repo, branch: targetBranch, localFiles: files, maxLocalFiles: 200,
      }).catch(() => null);
      assertContext();
      const provenSync = comparison?.remoteSha === result.commitSha && !comparison.isPartial &&
        comparison.modified === 0 && comparison.localOnly === 0 && comparison.remoteOnly === 0;
      await markRepoSyncSignature({
        projectId: project.id,
        linkedRepo: githubRepo,
        linkedBranch: targetBranch,
        remoteSha: result.commitSha,
        partial: !provenSync,
        files,
      });
      return provenSync ? null : "GitHub-Patch gespeichert. Der Gesamtabgleich ist noch offen.";
    } catch (error: unknown) {
      const message = getErrorMessage(error, "Auto-Sync fehlgeschlagen.");
      logger.warn("[CI Lite] Auto-Sync failed", { message });
      return `Auto-Sync konnte nicht bestätigt werden. ${message}`;
    }
  }, [githubRepo, branch]);

  const applyPatchFromText = useCallback(async () => {
    if (!projectData) {
      Alert.alert("Apply Patch", "Kein Projekt geladen.");
      return;
    }
    if (patchBusy) return;

    let patch: PreflightPatch;
    let summary = "";
    try {
      const v = validatePatchText();
      patch = v.patch;
      summary = v.summary;
    } catch (error: unknown) {
      const msg = getErrorMessage(error, "Patch konnte nicht validiert werden.");
      setPatchInfo(msg);
      Alert.alert("Apply Patch", msg);
      return;
    }

    const limits = checkPatchLimits(patch);
    const risk = analyzePatchRisk(patch);
    if (limits.hardFail) {
      Alert.alert("Apply Patch", `Blockiert: ${limits.reasons.join("; ")}`);
      return;
    }

    const needsConfirm = limits.softWarn || risk.reasons.length > 0;

    const doApply = async () => {
      setPatchBusy(true);
      try {
        if (!replaceProjectFiles) throw new Error("Projektdateien können nicht atomar ersetzt werden.");
        for (const path of patchTouchedPaths(patch)) {
          const validation = validateFilePath(path);
          if (!validation.valid || validation.normalized !== path) throw new Error(`Ungültiger Pfad im Patch: ${path}`);
        }
        const nextFiles = await applyPatch(projectData.files, patch);
        await replaceProjectFiles(nextFiles, (current) =>
          current === projectData && currentTarget.current.githubRepo === githubRepo &&
          currentTarget.current.branch === branch,
        );

        const syncNote = await syncPatchToGitHub(projectData, nextFiles, patch);
        setPatchInfo(`✅ Patch lokal gespeichert.\n${summary}${syncNote ? `\n\n⚠️ ${syncNote}` : ""}`);
      } catch (error: unknown) {
        const msg = getErrorMessage(error, "Patch konnte nicht angewendet werden.");
        setPatchInfo(msg);
        Alert.alert("Apply Patch", msg);
      } finally {
        setPatchBusy(false);
      }
    };

    if (!needsConfirm) {
      await doApply();
      return;
    }

    return new Promise<void>((resolve) => {
      Alert.alert(
        "Apply Patch",
        `Patch wirkt riskant/umfangreich.\n\n${summary}\n\nTrotzdem anwenden?`,
        [
          { text: "Abbrechen", style: "cancel", onPress: () => resolve() },
          { text: "Anwenden", style: "destructive", onPress: async () => { await doApply(); resolve(); } },
        ],
      );
    });
  }, [projectData, patchBusy, validatePatchText, replaceProjectFiles, syncPatchToGitHub, githubRepo, branch]);

  return {
    patchPanelOpen, setPatchPanelOpen,
    patchText, setPatchText,
    patchBusy, patchInfo,
    pastePatchFromClipboard,
    validatePatchAndShow,
    applyPatchFromText,
  };
}
