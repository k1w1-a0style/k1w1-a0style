// project/domain/projectFileMutations.ts
// Pure helpers for updating project files.
// Extracted from contexts/ProjectContext.tsx (PR-5) to keep the context slimmer.

import type { ProjectData, ProjectFile } from '../../shared/types/project';
import { normalizePath, validateFilePath } from '../../lib/validators';

const canKeepProjectFile = (file: ProjectFile): boolean => {
  const path = String(file?.path ?? '').trim();
  return !!path && validateFilePath(path).valid;
};

export const mergeProjectFiles = (
  existing: ProjectFile[],
  updates: ProjectFile[],
): ProjectFile[] => {
  const fileMap = new Map<string, ProjectFile>();

  for (const f of existing) {
    const path = normalizePath(f.path);
    if (fileMap.has(path)) throw new Error(`Mehrdeutiger Projektpfad: ${path}.`);
    fileMap.set(path, f);
  }

  for (const f of updates) {
    if (!canKeepProjectFile(f)) continue;
    fileMap.set(normalizePath(f.path), f);
  }

  return Array.from(fileMap.values());
};

export const applyProjectFileUpdates = (
  prev: ProjectData,
  files: ProjectFile[],
  newName?: string,
): ProjectData => {
  return {
    ...prev,
    files: mergeProjectFiles(prev.files, files),
    name: newName || prev.name,
  };
};

export function findFileOperationCollision(rawPaths: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const rawPath of rawPaths) {
    const path = normalizePath(rawPath);
    if (seen.has(path)) return path;
    seen.add(path);
  }
}
