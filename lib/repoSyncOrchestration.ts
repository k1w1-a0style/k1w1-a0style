import { Buffer } from "buffer";
import { sha256 } from "@noble/hashes/sha2";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { normalizePath } from "./validators";

import type { ProjectFile } from "../shared/types/project";

export type RepoSyncState =
  | "in_sync"
  | "out_of_sync"
  | "remote_changed"
  | "both_changed"
  | "conflict"
  | "partial"
  | "unknown";

type SyncRecord = { signature: string; remoteSha: string; partial: boolean };
const COMMIT_SHA = /^[a-f0-9]{40}$/i;

type AsyncStorageLike = {
  getItem?: ((key: string) => Promise<string | null>) | undefined;
  setItem?: ((key: string, value: string) => Promise<void>) | undefined;
  default?: AsyncStorageLike | undefined;
};

function resolveAsyncStorageGetItem(): ((key: string) => Promise<string | null>) | null {
  const storage = AsyncStorage as AsyncStorageLike;
  return storage.getItem ?? storage.default?.getItem ?? storage.default?.default?.getItem ?? null;
}

function resolveAsyncStorageSetItem(): ((key: string, value: string) => Promise<void>) | null {
  const storage = AsyncStorage as AsyncStorageLike;
  return storage.setItem ?? storage.default?.setItem ?? storage.default?.default?.setItem ?? null;
}

function scopeKey(projectId: string, repo: string, branch: string): string {
  return `repo_sync_v2::${encodeURIComponent(projectId)}::${encodeURIComponent(repo.toLowerCase())}::${encodeURIComponent(branch)}`;
}

function canonicalizeFilesForSignature(files: ProjectFile[]): {
  normalized: Array<{ path: string; contents: string[] }>;
  hasConflicts: boolean;
} {
  const byPathContents = new Map<string, Set<string>>();

  for (const file of Array.isArray(files) ? files : []) {
    const path = normalizePath(String(file?.path ?? ""));
    if (!path) continue;
    const content = String(file?.content ?? "");
    if (!byPathContents.has(path)) {
      byPathContents.set(path, new Set<string>());
    }
    byPathContents.get(path)?.add(content);
  }

  let hasConflicts = false;
  const normalized = Array.from(byPathContents.entries())
    .map(([path, contentSet]) => {
      const contents = Array.from(contentSet).sort();
      if (contents.length > 1) hasConflicts = true;
      return { path, contents };
    })
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

  return {
    normalized,
    hasConflicts,
  };
}

export function hasConflictingCanonicalFileVariants(files: ProjectFile[]): boolean {
  return canonicalizeFilesForSignature(files).hasConflicts;
}

export function computeProjectFilesSignature(files: ProjectFile[]): string {
  const { normalized } = canonicalizeFilesForSignature(files);

  const encoded = Buffer.from(JSON.stringify(normalized), "utf8");
  return `sha256:${Buffer.from(sha256(encoded)).toString("hex")}`;
}

export async function markRepoSyncSignature(params: {
  projectId?: string | null;
  linkedRepo?: string | null;
  linkedBranch?: string | null;
  remoteSha?: string | null;
  partial?: boolean;
  files: ProjectFile[];
  storageSetItem?: (key: string, value: string) => Promise<void>;
}): Promise<void> {
  const repo = params.linkedRepo?.trim();
  const branch = params.linkedBranch?.trim();
  const projectId = params.projectId?.trim();
  const remoteSha = params.remoteSha?.trim().toLowerCase();
  if (!repo || !branch || !projectId || !remoteSha || !COMMIT_SHA.test(remoteSha)) return;
  const setItem = params.storageSetItem ?? resolveAsyncStorageSetItem();
  if (!setItem || hasConflictingCanonicalFileVariants(params.files)) return;
  const record: SyncRecord = {
    signature: computeProjectFilesSignature(params.files),
    remoteSha,
    partial: params.partial ?? false,
  };
  await setItem(scopeKey(projectId, repo, branch), JSON.stringify(record));
}

export async function getRepoSyncState(params: {
  projectId?: string | null;
  linkedRepo?: string | null;
  linkedBranch?: string | null;
  remoteHeadSha?: string | null;
  files: ProjectFile[];
  storageGetItem?: (key: string) => Promise<string | null>;
}): Promise<RepoSyncState> {
  const repo = params.linkedRepo?.trim();
  const branch = params.linkedBranch?.trim();
  const projectId = params.projectId?.trim();
  const remoteHeadSha = params.remoteHeadSha?.trim().toLowerCase();
  if (!repo || !branch || !projectId || !remoteHeadSha || !COMMIT_SHA.test(remoteHeadSha)) return "unknown";
  const getItem = params.storageGetItem ?? resolveAsyncStorageGetItem();
  if (!getItem) return "unknown";
  if (hasConflictingCanonicalFileVariants(params.files)) return "conflict";
  const stored = await getItem(scopeKey(projectId, repo, branch)).catch(() => null);
  if (!stored) return "unknown";
  let record: Partial<SyncRecord> | null;
  try {
    record = JSON.parse(stored);
  } catch {
    return "unknown";
  }
  if (typeof record?.signature !== "string" || typeof record.remoteSha !== "string" ||
      !COMMIT_SHA.test(record.remoteSha) || typeof record.partial !== "boolean") return "unknown";

  const localChanged = record.signature !== computeProjectFilesSignature(params.files);
  const remoteChanged = record.remoteSha !== remoteHeadSha;
  if (remoteChanged) return localChanged ? "both_changed" : "remote_changed";
  if (record.partial) return "partial";
  return localChanged ? "out_of_sync" : "in_sync";
}
