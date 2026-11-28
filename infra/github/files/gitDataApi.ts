import { ProjectFile } from "../../../shared/types/project";
import { logger } from "../../../lib/logger";
import { MANAGED_WORKFLOWS, normalizeRepoPath } from "../utils";
import { normalizeFilesForRepoPush, normalizePatchDeletes, normalizePatchUpserts } from "./filePathCollections";
import { getGitHubToken } from "../tokenStore";
import { encodeGitBlobContentSha } from "./hash";
import { getErrorMessage, resolveTargetBranch } from "./shared";
import { commitTreeAndUpdateRef, createBlobFromProjectContent, fetchRepoBlobEntries, fetchRepoTreeEntries, readBaseCommitContext, validateProjectBase64Content } from "./gitObjectApiHelpers";
import type { RepoBlobEntry } from "./types";

// Architektur-Invariant: Git object flow remains based on /git/trees, /git/commits and /git/refs/heads/.
const MAX_GIT_DATA_TREE_ENTRIES = 200;

const ensureGitTreeEntryLimit = (count: number, context: string) => {
  if (count > MAX_GIT_DATA_TREE_ENTRIES) {
    throw new Error(
      `Zu viele Repo-Operationen für ${context}: ${count} > ${MAX_GIT_DATA_TREE_ENTRIES}. Bitte in kleineren Batches synchronisieren.`,
    );
  }
};

type WriteOptions = {
  branch?: string;
  message?: string;
  expectedHeadSha?: string;
  assertContext?: () => void;
};

async function writeRepoTreePatch(
  owner: string,
  repo: string,
  upserts: ProjectFile[],
  deletes: string[],
  options?: WriteOptions,
) {
  const targetBranch = options?.branch?.trim();
  if (!targetBranch) throw new Error("Explicit branch/ref is required.");
  if (!upserts.length && !deletes.length) return;
  for (const file of upserts) validateProjectBase64Content(file.content, file.path);

  const upsertPaths = new Set(upserts.map((file) => file.path));
  const deletePaths = new Set(deletes);
  if (upsertPaths.size !== upserts.length || deletePaths.size !== deletes.length) {
    throw new Error("Mehrfachoperationen auf demselben Repo-Pfad.");
  }
  for (const path of deletes) {
    if (upsertPaths.has(path)) throw new Error(`Widersprüchliche Repo-Operationen für ${path}.`);
  }
  for (const path of [...upsertPaths, ...deletePaths]) {
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = segments.slice(0, depth).join("/");
      if (upsertPaths.has(parent) || deletePaths.has(parent)) {
        throw new Error(`Repo-Operationen kollidieren bei ${parent}.`);
      }
    }
  }

  options?.assertContext?.();
  const token = await getGitHubToken();
  if (!token) throw new Error("GitHub token fehlt.");
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  const base = await readBaseCommitContext({ owner, repo, targetBranch, token, headers });
  if (options?.expectedHeadSha && base.baseCommitSha !== options.expectedHeadSha) {
    throw new Error("Push abgebrochen: Der Remote-Branch hat sich seit der Auswahl geändert.");
  }
  const baseEntries = await fetchRepoTreeEntries({ owner, repo, treeRef: base.baseTreeSha, headers });
  const byPath = new Map(baseEntries.map((entry) => [entry.path, entry]));
  const modeForPath = (path: string) => {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = byPath.get(segments.slice(0, index).join("/"));
      if (ancestor && ancestor.type !== "tree") throw new Error(`Repo-Pfad kollidiert mit ${ancestor.path}.`);
    }
    const current = byPath.get(path);
    if (!current) return undefined;
    if (current.type !== "blob" || (current.mode !== "100644" && current.mode !== "100755")) {
      throw new Error(`Nicht unterstützter Git-Dateityp: ${path}`);
    }
    return current.mode;
  };
  const upsertModes = upserts.map((file) => modeForPath(file.path) ?? "100644");
  const treeEntries: Array<Record<string, unknown>> = [];
  for (const path of deletes) {
    const mode = modeForPath(path);
    if (mode) treeEntries.push({ path, mode, type: "blob", sha: null });
  }
  for (const [index, file] of upserts.entries()) {
    options?.assertContext?.();
    const sha = await createBlobFromProjectContent(owner, repo, file.path, file.content, headers);
    treeEntries.push({ path: file.path, mode: upsertModes[index], type: "blob", sha });
  }
  if (!treeEntries.length) return { commitSha: base.baseCommitSha };

  options?.assertContext?.();
  return commitTreeAndUpdateRef({
    owner, repo, targetBranch, headers, ...base, treeEntries,
    message: options?.message?.trim() || "chore: sync",
    assertContext: options?.assertContext,
  });
}

export const pushFilesToRepo = (
  owner: string,
  repo: string,
  files: ProjectFile[],
  branch?: string,
) => pushFilesToRepoAdvanced(owner, repo, files, { branch });

export const pushFilesToRepoAdvanced = async (
  owner: string,
  repo: string,
  files: ProjectFile[],
  options?: WriteOptions,
) => {
  const normalizedFiles = normalizeFilesForRepoPush(files);
  ensureGitTreeEntryLimit(normalizedFiles.length, "pushFilesToRepoAdvanced");
  return writeRepoTreePatch(owner, repo, normalizedFiles, [], options);
};

export const applyRepoFilePatchAtomic = async (
  owner: string,
  repo: string,
  patch: { upsert?: ProjectFile[]; delete?: string[] },
  options?: WriteOptions,
) => {
  const upserts = normalizePatchUpserts(patch.upsert ?? []);
  const deletes = normalizePatchDeletes(patch.delete ?? []);
  ensureGitTreeEntryLimit(upserts.length + deletes.length, "applyRepoFilePatchAtomic");
  return writeRepoTreePatch(owner, repo, upserts, deletes, options);
};

export const listRepoBlobEntries = async (params: {
  owner: string;
  repo: string;
  ref?: string;
}): Promise<RepoBlobEntry[]> => {
  const token = await getGitHubToken();
  if (!token) throw new Error("GitHub token fehlt.");

  const ref = (params.ref || "").trim();
  const treeRef = ref || (await resolveTargetBranch(params.owner, params.repo, undefined)).trim();
  if (!treeRef) throw new Error("Explicit branch/ref is required.");

  return await fetchRepoBlobEntries({
    owner: params.owner,
    repo: params.repo,
    treeRef,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
    },
  });
};

export const listRepoBlobPaths = async (params: {
  owner: string;
  repo: string;
  ref?: string;
}): Promise<string[]> => {
  const entries = await listRepoBlobEntries(params);
  return entries.map((e) => e.path);
};

export const compareLocalFilesWithRepo = async (params: {
  owner: string;
  repo: string;
  branch?: string;
  localFiles: ProjectFile[];
  maxLocalFiles?: number;
}): Promise<{
  modified: number;
  localOnly: number;
  remoteOnly: number;
  skipped: number;
  error: number;
  checkedLocalFiles: number;
  totalLocalFiles: number;
  isPartial: boolean;
  countsAreLowerBounds: boolean;
  remoteSha: string;
}> => {
  const token = await getGitHubToken();
  if (!token) throw new Error("GitHub token fehlt.");

  const branch = await resolveTargetBranch(params.owner, params.repo, params.branch);
  const localLimit = Math.max(1, Math.min(200, Number(params.maxLocalFiles ?? 40)));

  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` };
  const base = await readBaseCommitContext({ ...params, targetBranch: branch, token, headers });
  const tree = await fetchRepoTreeEntries({ ...params, treeRef: base.baseTreeSha, headers });
  const allRemoteEntries = tree.filter((entry) => entry.type !== "tree");
  let hasExcludedEntries = false;

  const remoteShaByPath = new Map<string, string>();
  for (const entry of allRemoteEntries) {
    const p = normalizeRepoPath(entry.path);
    if (p.startsWith(".github/workflows/") && !MANAGED_WORKFLOWS.has(p)) continue;
    if (p !== entry.path || entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
      hasExcludedEntries = true;
      continue;
    }
    remoteShaByPath.set(p, entry.sha);
  }

  const normalizedLocalFiles = [...params.localFiles]
    .map((f) => ({
      path: normalizeRepoPath(String(f.path || "").trim()),
      content: String(f.content ?? ""),
    }))
    .filter((f) => !!f.path);
  if (new Set(normalizedLocalFiles.map((file) => file.path)).size !== normalizedLocalFiles.length ||
      normalizedLocalFiles.length !== params.localFiles.length) hasExcludedEntries = true;

  const totalLocalFiles = normalizedLocalFiles.length;
  const localFiles = normalizedLocalFiles.slice(0, localLimit);
  const checkedLocalFiles = localFiles.length;
  const localScanTruncated = checkedLocalFiles < totalLocalFiles;

  let modified = 0;
  let localOnly = 0;
  let skipped = 0;
  let errorCount = 0;

  for (const lf of localFiles) {
    if (lf.path.startsWith(".github/workflows/") && !MANAGED_WORKFLOWS.has(lf.path)) {
      skipped++;
      continue;
    }

    const remoteSha = remoteShaByPath.get(lf.path);
    if (!remoteSha) {
      localOnly++;
      continue;
    }

    try {
      validateProjectBase64Content(lf.content, lf.path);
      const localSha = encodeGitBlobContentSha(lf.content);
      if (localSha !== remoteSha) modified++;
    } catch (error: unknown) {
      logger.debug("[compareLocalFilesWithRepo] Failed to hash local blob", {
        path: lf.path,
        reason: getErrorMessage(error, "unknown"),
      });
      errorCount++;
    }
  }

  const allLocalPaths = new Set(normalizedLocalFiles.map((file) => file.path));

  let remoteOnly = 0;
  for (const remotePath of remoteShaByPath.keys()) {
    if (!allLocalPaths.has(remotePath)) remoteOnly++;
  }

  const hasCountUncertainty = errorCount > 0 || hasExcludedEntries;
  const isPartial = localScanTruncated || hasCountUncertainty;
  const countsAreLowerBounds = localScanTruncated || hasCountUncertainty;

  return {
    modified,
    localOnly,
    remoteOnly,
    skipped,
    error: errorCount,
    checkedLocalFiles,
    totalLocalFiles,
    isPartial,
    countsAreLowerBounds,
    remoteSha: base.baseCommitSha,
  };
};
