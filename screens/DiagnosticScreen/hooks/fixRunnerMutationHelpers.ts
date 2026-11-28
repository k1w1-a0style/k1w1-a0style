import type { ProjectFile } from "../../../shared/types/project";
import type { ReplaceProjectFiles } from "../../../contexts/projectContext/projectContext.contracts";
import type { PreflightPatch } from "../../../lib/diagnostics/preflightTypes";
import { applyPatch, prepareProjectPatch } from "../../../lib/diagnostics/patchEngine";
import { findOwnershipViolations } from "../../../lib/projectOwnership";
import { normalizePath } from "../../../lib/validators";
import type { FixHistoryEntry } from "../types";
import { sameProjectFiles } from "./useDiagnosticFixRunnerHelpers";

export const countPatchOperations = (patch: PreflightPatch): number =>
  (patch.upsert?.length ?? 0) + (patch.delete?.length ?? 0) + (patch.jsonMerge?.length ?? 0);

export const collectNormalizedTouchedPaths = (patch: PreflightPatch): string[] =>
  prepareProjectPatch(patch).paths.sort();

export const buildPatchApplyState = async (params: {
  patch: PreflightPatch;
  currentFiles: ProjectFile[];
}): Promise<{ nextFiles: ProjectFile[]; changes: FixHistoryEntry["changes"] }> => {
  const touched = collectNormalizedTouchedPaths(params.patch);
  const violations = findOwnershipViolations("diagnosisAutofix", touched);
  if (violations.length) {
    throw new Error(`Patch überschreitet Ownership-Grenzen: ${violations.map((entry) => entry.reason).join(", ")}`);
  }
  const nextFiles = await applyPatch(params.currentFiles, params.patch);
  const before = new Map(params.currentFiles.map(({ path, content }) => [normalizePath(path), content]));
  const after = new Map(nextFiles.map(({ path, content }) => [normalizePath(path), content]));
  const changes = touched.flatMap((path) => {
    const previous = before.get(path);
    const applied = after.get(path);
    return previous === applied ? [] : [{ path, previous, applied }];
  });
  return { nextFiles, changes };
};

export function undoPatchFiles(entry: FixHistoryEntry, projectId: string, currentFiles: ProjectFile[]): ProjectFile[] {
  if (entry.projectId !== projectId) throw new Error("Der rückgängig zu machende Fix gehört zu einem anderen Projekt.");

  const current = new Map(currentFiles.map((file) => [file.path, file] as const));
  for (const { path, previous, applied } of entry.changes) {
    if (current.get(path)?.content !== applied) {
      throw new Error(`Dateikonflikt beim Rückgängigmachen: ${path} wurde zwischenzeitlich geändert.`);
    }
    if (previous === undefined) current.delete(path);
    else current.set(path, { path, content: previous });
  }

  return [...current.values()];
}

export const applyUndoHistoryEntry = async (params: {
  entry: FixHistoryEntry;
  projectId: string;
  currentFiles: ProjectFile[];
  replaceProjectFiles: ReplaceProjectFiles;
}) => {
  const nextFiles = undoPatchFiles(params.entry, params.projectId, params.currentFiles);
  await params.replaceProjectFiles(nextFiles, (current) =>
    current.id === params.projectId && sameProjectFiles(current.files, params.currentFiles),
  );
  return nextFiles;
};
