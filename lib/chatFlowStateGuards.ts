// NOTE: This module runs inside the React Native app runtime (via useChatAIFlow).
// Keep it free of Node-only imports (e.g. `node:crypto` / `crypto`) to avoid Metro
// resolution failures on device bundles.
import type { ApplyFilesResult } from "./fileWriter";
import { applyFileOpsToProject } from "./fileWriter";
import type { ProjectFile } from "../shared/types/project";
import { normalizePath } from "./validators";

export type PendingChangeLike = {
  files: ProjectFile[];
  proposedFiles?: ProjectFile[];
  proposedDeletePaths?: string[];
  proposedRenames?: Array<{ from: string; to: string }>;
  baseProjectDigest?: string;
  baseFileContents?: ReadonlyMap<string, string | undefined>;
};

function hashStringRuntimeSafe(value: string): string {
  let h1 = 0xdeadbeef ^ value.length;
  let h2 = 0x41c6ce57 ^ value.length;

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function buildProjectStateDigest(files: ProjectFile[]): string {
  const normalized = [...(files ?? [])]
    .map((f) => ({ path: String(f.path ?? ""), content: String(f.content ?? "") }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const material = normalized.map((f) => `${f.path}\n${f.content}`).join("\n---\n");
  return hashStringRuntimeSafe(material);
}

export function captureProposalBase(
  files: ProjectFile[],
  pending: PendingChangeLike,
): ReadonlyMap<string, string | undefined> {
  const existing = new Map(files.map(({ path, content }) => [normalizePath(path), content]));
  const touched = [
    ...(pending.proposedFiles ?? pending.files).map(({ path }) => path),
    ...(pending.proposedDeletePaths ?? []),
    ...(pending.proposedRenames ?? []).flatMap(({ from, to }) => [from, to]),
  ];
  return new Map(touched.map((path) => normalizePath(path)).map((path) => [path, existing.get(path)]));
}

export function rebasePendingChangeOnLatest(
  latestFiles: ProjectFile[],
  pending: PendingChangeLike,
): {
  applyResult: ApplyFilesResult;
  driftDetected: boolean;
} {
  const driftDetected = Boolean(
    pending.baseProjectDigest && pending.baseProjectDigest !== buildProjectStateDigest(latestFiles),
  );
  if (pending.baseFileContents) {
    const actual = captureProposalBase(latestFiles, pending);
    const conflicts = [...actual]
      .filter(([path, value]) => !pending.baseFileContents?.has(path) || pending.baseFileContents.get(path) !== value)
      .map(([path]) => path);
    if (conflicts.length) {
      throw new Error(`Dateikonflikt seit dem KI-Vorschlag: ${conflicts.join(", ")}. Bitte Vorschlag neu erstellen.`);
    }
  } else if (driftDetected) {
    throw new Error("Projektstand des KI-Vorschlags ist veraltet. Bitte Vorschlag neu erstellen.");
  }
  const incoming = Array.isArray(pending.proposedFiles)
    ? pending.proposedFiles
    : pending.files;
  const applyResult = applyFileOpsToProject(latestFiles, incoming, {
    deletePaths: pending.proposedDeletePaths ?? [],
    renames: pending.proposedRenames ?? [],
  });
  return { applyResult, driftDetected };
}
