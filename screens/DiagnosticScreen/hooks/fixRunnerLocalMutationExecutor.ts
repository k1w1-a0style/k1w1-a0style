import type { MutableRefObject } from "react";

import type { ProjectData, ProjectFile } from "../../../shared/types/project";
import type { PreflightPatch } from "../../../lib/diagnostics/preflightTypes";
import { DiagnosticFixApplyError } from "../../../lib/diagnostics/fixResultContract";
import type { ReplaceProjectFiles } from "../../../contexts/projectContext/projectContext.contracts";
import type { FixHistoryEntry } from "../types";
import {
  applyUndoHistoryEntry,
  buildPatchApplyState,
  countPatchOperations,
  undoPatchFiles,
} from "./fixRunnerMutationHelpers";
import { sameProjectFiles } from "./useDiagnosticFixRunnerHelpers";

export type ApplyPatchLocalResult = {
  status: "patch_applied";
  localChangeApplied: boolean;
  partial: boolean;
  nextFiles: ProjectFile[];
  historyEntry: FixHistoryEntry;
};

export async function applyPatchLocally(params: {
  label: string;
  patch: PreflightPatch;
  projectRef: MutableRefObject<ProjectData | null>;
  replaceProjectFiles: ReplaceProjectFiles;
}): Promise<ApplyPatchLocalResult> {
  const { label, patch, projectRef, replaceProjectFiles } = params;

  const project = projectRef.current;
  if (!project?.id) throw new Error("Kein Projekt mit gültiger ID geladen.");

  const { id: projectId, files: currentFiles } = project;
  const operationCount = countPatchOperations(patch);
  if (operationCount === 0) {
    throw new DiagnosticFixApplyError({
      message: "Patch enthält keine anwendbaren Änderungen.",
      status: "blocked",
    });
  }

  try {
    const { nextFiles, changes } = await buildPatchApplyState({ patch, currentFiles });

    if (sameProjectFiles(currentFiles, nextFiles)) {
      throw new DiagnosticFixApplyError({
        message: "Patch hat lokal keine wirksamen Änderungen erzeugt.",
        status: "blocked",
      });
    }

    await replaceProjectFiles(nextFiles, (current) =>
      current.id === projectId && sameProjectFiles(current.files, currentFiles),
    );

    return {
      status: "patch_applied",
      localChangeApplied: true,
      partial: false,
      nextFiles,
      historyEntry: { label, at: Date.now(), projectId, changes },
    };
  } catch (error: unknown) {
    if (error instanceof DiagnosticFixApplyError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : "Patch konnte nicht angewendet werden.";
    throw new DiagnosticFixApplyError({
      message,
      status: "failed",
      partial: false,
      localChangeApplied: false,
    });
  }
}

export async function undoHistoryEntry(params: {
  entry: FixHistoryEntry;
  projectId: string;
  currentFiles: ProjectFile[];
  replaceProjectFiles: ReplaceProjectFiles;
}) {
  return applyUndoHistoryEntry(params);
}

export async function undoHistoryEntries(params: {
  entries: FixHistoryEntry[];
  projectId: string;
  currentFiles: ProjectFile[];
  replaceProjectFiles: ReplaceProjectFiles;
}): Promise<{ undone: number; failedMessage?: string; nextFiles: ProjectFile[] }> {
  try {
    let nextFiles = params.currentFiles;
    for (const entry of params.entries) nextFiles = undoPatchFiles(entry, params.projectId, nextFiles);
    if (params.entries.length) {
      await params.replaceProjectFiles(nextFiles, (current) =>
        current.id === params.projectId && sameProjectFiles(current.files, params.currentFiles),
      );
    }
    return { undone: params.entries.length, nextFiles };
  } catch (error) {
    return {
      undone: 0,
      failedMessage: error instanceof Error ? error.message : "Unbekannter Fehler",
      nextFiles: params.currentFiles,
    };
  }
}
