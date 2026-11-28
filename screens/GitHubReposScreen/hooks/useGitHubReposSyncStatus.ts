import { useCallback, useEffect, useRef, useState } from "react";

import type { MutableRefObject } from "react";
import { compareLocalFilesWithRepo } from "../../../infra/github/githubService";
import { resolveSyncStatusPrecheck } from "./useGitHubReposScreenHelpers";
import { getRepoSyncState, markRepoSyncSignature, type RepoSyncState } from "../../../lib/repoSyncOrchestration";
import type { ProjectFile } from "../../../shared/types/project";

export type SyncStatus = {
  state: RepoSyncState;
  checking: boolean;
  modified: number;
  localOnly: number;
  remoteOnly: number;
  skipped: number;
  error: number;
  checkedLocalFiles: number;
  totalLocalFiles: number;
  isPartial: boolean;
  partialReason: string | null;
  countsAreLowerBounds: boolean;
  checkedAt: number | null;
};

export const EMPTY_SYNC_STATUS: SyncStatus = {
  state: "unknown",
  checking: false,
  modified: 0,
  localOnly: 0,
  remoteOnly: 0,
  skipped: 0,
  error: 0,
  checkedLocalFiles: 0,
  totalLocalFiles: 0,
  isPartial: false,
  partialReason: null,
  countsAreLowerBounds: false,
  checkedAt: null,
};

type Deps = {
  projectId?: string | null;
  activeRepo: string | null;
  activeBranch: string | null;
  normalizedLocalFiles: ProjectFile[];
  isMountedRef: MutableRefObject<boolean>;
};

export function useGitHubReposSyncStatus(deps: Deps) {
  const { projectId, activeRepo, activeBranch, normalizedLocalFiles } = deps;

  const [syncStatus, setSyncStatus] = useState<SyncStatus>(EMPTY_SYNC_STATUS);
  const syncStatusRunRef = useRef(0);
  const selectionRef = useRef(deps);
  selectionRef.current = deps;

  const refreshSyncStatus = useCallback(async () => {
    const { projectId, activeRepo, activeBranch, normalizedLocalFiles, isMountedRef } = selectionRef.current;
    const runId = ++syncStatusRunRef.current;
    const stillCurrent = () => {
      const current = selectionRef.current;
      return isMountedRef.current && runId === syncStatusRunRef.current &&
        current.projectId === projectId && current.activeRepo === activeRepo &&
        current.activeBranch === activeBranch && current.normalizedLocalFiles === normalizedLocalFiles;
    };
    const commitSyncStatus = (next: SyncStatus) => {
      if (!stillCurrent()) return;
      setSyncStatus(next);
    };

    const precheck = resolveSyncStatusPrecheck({
      activeRepo,
      activeBranch,
    });

    if (precheck.status === "missing_repo") {
      commitSyncStatus({ ...EMPTY_SYNC_STATUS, checkedAt: Date.now() });
      return;
    }
    if (precheck.status === "invalid_repo") {
      commitSyncStatus({ ...EMPTY_SYNC_STATUS, checkedAt: Date.now(), error: 1 });
      return;
    }
    if (precheck.status === "missing_branch") {
      commitSyncStatus({ ...EMPTY_SYNC_STATUS, checkedAt: Date.now(), error: 1 });
      return;
    }

    const parsed = precheck.repoParts;
    const branch = precheck.branch;
    if (!parsed) return;

    commitSyncStatus({ ...EMPTY_SYNC_STATUS, checking: true });

    try {
      const stats = await compareLocalFilesWithRepo({
        owner: parsed.owner,
        repo: parsed.repo,
        branch,
        localFiles: normalizedLocalFiles,
        maxLocalFiles: 40,
      });
      const partialReason = stats.isPartial
        ? stats.checkedLocalFiles < stats.totalLocalFiles
          ? `Nur ${stats.checkedLocalFiles}/${stats.totalLocalFiles} lokale Dateien geprüft (lokales Limit aktiv). Kein Full-Sync-Schluss möglich.`
          : "Vergleich enthält unsichere Zählungen (z. B. Hash-Fehler). Kein Full-Sync-Schluss möglich."
        : null;
      if (!stillCurrent()) return;
      let state: RepoSyncState = stats.isPartial ? "partial" : "unknown";
      if (!stats.isPartial && /^[0-9a-f]{40}$/i.test(stats.remoteSha)) {
        const selection = { projectId, linkedRepo: activeRepo, linkedBranch: branch, files: normalizedLocalFiles };
        if (stats.modified === 0 && stats.localOnly === 0 && stats.remoteOnly === 0 && stats.error === 0) {
          state = "in_sync";
          await markRepoSyncSignature({ ...selection, remoteSha: stats.remoteSha }).catch(() => undefined);
        } else {
          state = await getRepoSyncState({ ...selection, remoteHeadSha: stats.remoteSha });
          if (state === "in_sync") state = "conflict";
        }
      }
      commitSyncStatus({ checking: false, ...stats, state, partialReason, checkedAt: Date.now() });
    } catch {
      commitSyncStatus({ ...EMPTY_SYNC_STATUS, checking: false, error: 1, checkedAt: Date.now() });
    }
  }, []);

  useEffect(() => {
    if (!activeRepo) {
      setSyncStatus(EMPTY_SYNC_STATUS);
      return;
    }
    void refreshSyncStatus();
  }, [projectId, activeRepo, activeBranch, normalizedLocalFiles, refreshSyncStatus]);

  return {
    syncStatus,
    refreshSyncStatus,
  };
}
