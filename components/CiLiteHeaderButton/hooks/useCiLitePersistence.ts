import type { CiLiteArtifactResult } from "./ciLiteWorkflow.contracts";
import { useEffect } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

import { buildPersistCiLiteEntries, readPersistedCiLiteSelection, type PersistedCiLiteSnapshot } from "../../../lib/ciLitePersistence";
import { getBranchHeadSha } from "../../../infra/github/githubService";
import { logger } from "../../../lib/logger";
import { runCleanupTask } from "../../../lib/safeCleanup";
import { WORKFLOW_CI_LITE } from "../types";

type UseCiLitePersistenceHydrationParams = {
  githubRepo: string;
  branch: string;
  hasActiveRunContext: boolean;
  setHydratedSnapshot: (snapshot: PersistedCiLiteSnapshot | null) => void;
};

export function useCiLitePersistenceHydration({
  githubRepo,
  branch,
  hasActiveRunContext,
  setHydratedSnapshot,
}: UseCiLitePersistenceHydrationParams) {
  useEffect(() => {
    let cancelled = false;

    if (!githubRepo || !branch) {
      setHydratedSnapshot(null);
      return () => {
        cancelled = true;
      };
    }

    if (hasActiveRunContext) {
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      const persisted = await readPersistedCiLiteSelection({
        repoFullName: githubRepo,
        branchName: branch,
        deps: {
          storageGetItem: (key: string) => AsyncStorage.getItem(key),
          readBranchHeadSha: getBranchHeadSha,
        },
      });

      if (!cancelled) {
        setHydratedSnapshot(persisted.snapshot);
      }
    })().catch((error: unknown) => {
      logger.warn("[CiLiteWorkflow] hydrate persisted CI-Lite snapshot failed", { err: error });
      if (!cancelled) setHydratedSnapshot(null);
    });

    return () => {
      cancelled = true;
    };
  }, [branch, githubRepo, hasActiveRunContext, setHydratedSnapshot]);
}

type UseCiLitePersistenceSnapshotParams = {
  workflowRun: {
    id: number;
    status: string;
    conclusion?: string | null;
    updated_at: string;
  } | null;
  workflowId: string;
  runId: number | null;
  githubRepo: string;
  targetRef: string | null;
  branch: string;
  jobId: string | null;
  artifactResult: CiLiteArtifactResult | null;
};

export function useCiLitePersistenceSnapshot({
  workflowRun,
  workflowId,
  runId,
  githubRepo,
  targetRef,
  branch,
  jobId,
  artifactResult,
}: UseCiLitePersistenceSnapshotParams) {
  useEffect(() => {
    if (!workflowRun || workflowId !== WORKFLOW_CI_LITE || workflowRun.status !== "completed") return;
    if (runId == null || workflowRun.id !== runId) return;
    if (!githubRepo || !targetRef || targetRef.trim() !== branch.trim()) return;

    if (!artifactResult || artifactResult.githubRepo !== githubRepo ||
      artifactResult.workflowId !== workflowId || artifactResult.runId !== runId) return;
    if (artifactResult.ref && artifactResult.ref !== targetRef.trim()) return;
    const sourceCommitSha = artifactResult.source_commit_sha ?? "";
    const runAtMs = Date.parse(workflowRun.updated_at);
    if (!/^[0-9a-f]{40}$/i.test(sourceCommitSha) || !Number.isFinite(runAtMs) || runAtMs <= 0) return;
    const lintOk = artifactResult.eslint_exit === 0;
    const typeOk = artifactResult.tsc_exit === 0;

    void runCleanupTask(
      () =>
        AsyncStorage.multiSet(
          buildPersistCiLiteEntries({
            // Preferred source of truth is the repo/branch-scoped snapshot.
            // The legacy flat keys are mirrored only temporarily for migration compatibility.
            snapshot: {
              repo: githubRepo,
              branch: (targetRef || branch || "").trim(),
              sha: sourceCommitSha,
              checkoutVerified: true,
              runAtMs,
              workflowId,
              jobId,
              runId: workflowRun?.id ?? null,
              conclusion: String(workflowRun?.conclusion || ""),
              lintOk,
              typecheckOk: typeOk,
            },
          }),
        ),
      "[CiLiteWorkflow] persist CI-Lite snapshot failed",
    );
  }, [artifactResult, branch, githubRepo, jobId, runId, targetRef, workflowId, workflowRun]);
}
