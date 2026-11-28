import type { ProjectFile } from "../../shared/types/project";
import type { PreflightPatch } from "./preflightTypes";
import { findFileOperationCollision } from "../../project/domain/projectFileMutations";
import { validateFileContent, validateFilePath, normalizePath } from "../validators";
import { applyJsonMergePatchSafe } from "./smartPatch";

const MAX_PATCH_OPERATIONS = 200;

function validatedPath(path: string): string {
  const validation = validateFilePath(path);
  if (!validation.valid || !validation.normalized || path.includes("\0")) {
    throw new Error(`Patch abgebrochen: Unsicherer Dateipfad "${path}".`);
  }
  return validation.normalized;
}

export function prepareProjectPatch(patch: PreflightPatch) {
  const deletes = patch.delete ?? [];
  const upserts = patch.upsert ?? [];
  const merges = patch.jsonMerge ?? [];
  const count = deletes.length + upserts.length + merges.length;
  if (count > MAX_PATCH_OPERATIONS) {
    throw new Error(
      `Patch abgebrochen: ${count} Operationen ueberschreiten das Limit ${MAX_PATCH_OPERATIONS}.`,
    );
  }

  const deletePaths = deletes.map(validatedPath);
  const upsert = upserts.map(({ path, content }) => {
    const normalized = validatedPath(path);
    if (!validateFileContent(content ?? "").valid) {
      throw new Error(`Ungültiger Dateiinhalt im Patch: ${normalized}.`);
    }
    return { path: normalized, content: content ?? "" };
  });
  const jsonMerge = merges.map((entry) => ({ ...entry, path: validatedPath(entry.path) }));
  const paths = [...deletePaths, ...upsert.map(({ path }) => path), ...jsonMerge.map(({ path }) => path)];
  const conflict = findFileOperationCollision(paths);
  if (conflict !== undefined) throw new Error(`Widersprüchliche Patch-Operationen für ${conflict}.`);
  return { deletePaths, upsert, jsonMerge, paths };
}

export async function applyPatch(
  files: ProjectFile[],
  patch: PreflightPatch,
): Promise<ProjectFile[]> {
  const { deletePaths, upsert, jsonMerge } = prepareProjectPatch(patch);
  const nextMap = new Map<string, ProjectFile>();
  for (const file of files) {
    const path = normalizePath(file.path);
    if (nextMap.has(path)) throw new Error(`Mehrdeutiger Projektpfad: ${path}.`);
    nextMap.set(path, file);
  }

  for (const path of deletePaths) nextMap.delete(path);
  for (const file of upsert) nextMap.set(file.path, file);

  // Canonicalize only affected merge targets. Other existing files stay intact.
  for (const { path } of jsonMerge) {
    const file = nextMap.get(path);
    if (file) nextMap.set(path, { ...file, path });
  }
  const nextFiles = [...nextMap.values()];
  if (!jsonMerge.length) return nextFiles;
  const merged = await applyJsonMergePatchSafe(nextFiles, jsonMerge);
  const mergedPaths = new Set(jsonMerge.map(({ path }) => path));
  for (const file of merged) {
    if (mergedPaths.has(file.path) && !validateFileContent(file.content).valid) {
      throw new Error(`Ungültiger Dateiinhalt nach JSON-Merge: ${file.path}.`);
    }
  }
  return merged;
}

export const applyPreflightPatch = applyPatch;
