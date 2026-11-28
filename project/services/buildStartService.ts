import type { ProjectData } from "../../shared/types/project";
import { v4 as uuidv4 } from "uuid";
// project/services/buildStartService.ts
// Extracted from ProjectContext.startBuild to keep ProjectContext lean.
// Behavior is intentionally kept the same.

import { ensureSupabaseClient } from "../../lib/supabase";
import { logger } from "../../lib/logger";
import {
  getWorkflowAdminKey,
  compareLocalFilesWithRepo,
  getBranchHeadSha,
  pushFilesToRepoAdvanced,
} from "../../infra/github/githubService";
import { SUPABASE_EDGE_FUNCTIONS } from "../../shared/constants/supabase";
import {
  getRepoSyncState,
  hasConflictingCanonicalFileVariants,
  markRepoSyncSignature,
} from "../../lib/repoSyncOrchestration";
import { hasLikelyAllowedOperatorRoleForUiPrecheck } from "../../lib/auth/operatorJwt";
import { buildEdgeOwnerAuthHeaders } from "../../lib/edgeOwnerAuthHeaders";
import { buildOperatorPrecheckMessage } from "../../lib/auth/operatorContract";
import { getCanonicalProjectFilesForOps, getSourceProjectFiles } from "../../lib/getMaterializedProjectFiles";
import {
  assertBuildReadiness as assertBuildReadinessContract,
  type BuildReadinessDeps,
  type BuildReadinessOptions,
  type BuildReadinessOkResult,
} from "../../lib/buildReadiness";

// Invariant marker phrases for operator-provisioning contract checks:
// "JWT role=build_admin (oder service_role fuer Server-Caller)"
// "ausserhalb dieses Repos per Supabase-User-Claim vergeben"
// "Normale eingeloggte Nutzer ohne extern provisionierten build_admin-Claim"

export type StartBuildProfile = "development" | "preview" | "production";

export type StartBuildJobResult = {
  jobId: string;
  githubRepo: string;
  branch: string;
  buildProfile: StartBuildProfile;
  sourceCommitSha: string;
  dispatchStatus: "queued" | "dispatch_unknown";
};

type EdgeBuildInvokePayload = {
  ok?: boolean;
  error?: string;
  details?: { message?: unknown };
  jobId?: unknown;
  job_id?: unknown;
  job?: { id?: unknown };
  approvedCommitSha?: unknown;
  dispatchStatus?: unknown;
};

type ParsedGitHubRepo = {
  fullName: string;
  owner: string;
  repo: string;
};

const GITHUB_REPO_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function normalizeGitHubRepoFullName(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function parseStrictGitHubRepoFullName(raw: unknown): ParsedGitHubRepo | null {
  const normalized = normalizeGitHubRepoFullName(raw);
  if (!normalized) return null;
  if (/\s/.test(normalized)) return null;

  const parts = normalized.split("/");
  if (parts.length !== 2) return null;

  const [owner, repo] = parts;
  if (!owner || !repo) return null;
  if (!GITHUB_REPO_SEGMENT_PATTERN.test(owner) || !GITHUB_REPO_SEGMENT_PATTERN.test(repo)) return null;
  if (owner.endsWith(".") || repo.endsWith(".")) return null;
  if (owner.includes("..") || repo.includes("..")) return null;

  return {
    fullName: `${owner}/${repo}`,
    owner,
    repo,
  };
}

function normalizeProfile(profile?: string): StartBuildProfile {
  return profile === "development" || profile === "preview" || profile === "production"
    ? profile
    : "preview";
}

function normalizeBuildJobId(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return /^[1-9]\d*$/.test(trimmed) ? trimmed : null;
  }
  return null;
}

function asEdgeBuildInvokePayload(raw: unknown): EdgeBuildInvokePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const details =
    obj.details && typeof obj.details === "object"
      ? (obj.details as Record<string, unknown>)
      : undefined;
  const job = obj.job && typeof obj.job === "object" ? (obj.job as Record<string, unknown>) : undefined;
  return {
    ok: typeof obj.ok === "boolean" ? obj.ok : undefined,
    error: typeof obj.error === "string" ? obj.error : undefined,
    details: details ? { message: details.message } : undefined,
    jobId: obj.jobId,
    job_id: obj.job_id,
    job: job ? { id: job.id } : undefined,
    approvedCommitSha: obj.approved_commit_sha,
    dispatchStatus: obj.status,
  };
}

export async function assertBuildReadiness(
  project: ProjectData,
  deps: BuildReadinessDeps = {},
  options: BuildReadinessOptions = {},
): Promise<BuildReadinessOkResult> {
  return assertBuildReadinessContract(project, deps, options);
}

export async function startBuildJob(params: {
  project: ProjectData;
  buildProfile?: string;
  deps?: BuildReadinessDeps;
  isCurrentProject?: () => boolean;
}): Promise<StartBuildJobResult> {
  const { project, buildProfile, deps } = params;
  const assertCurrentProject = () => {
    if (params.isCurrentProject && !params.isCurrentProject()) {
      throw new Error("Build blockiert: Das Projekt oder seine Auswahl wurde inzwischen geändert.");
    }
  };
  const sourceFiles = getSourceProjectFiles(project);
  const canonicalOpsFiles = getCanonicalProjectFilesForOps(project);

  if (!canonicalOpsFiles.length) {
    throw new Error("Projekt ist leer. Es gibt keine Dateien zum Bauen.");
  }

  const normalizedGithubRepo = normalizeGitHubRepoFullName(project.linkedRepo);
  const parsedRepo = parseStrictGitHubRepoFullName(normalizedGithubRepo);
  if (!parsedRepo) {
    throw new Error('GitHub-Repo ist ungueltig. Erwartet wird exakt "owner/repo" ohne Leerzeichen oder Zusatzsegmente.');
  }

  const githubRepo = parsedRepo.fullName;

  const profile = normalizeProfile(buildProfile);
  const buildBranch = (project.linkedBranch ?? "").trim();
  if (!buildBranch) {
    await assertBuildReadiness(project, deps, { projectFiles: canonicalOpsFiles });
  }
  if (hasConflictingCanonicalFileVariants(sourceFiles)) {
    throw new Error("Build blockiert: Der lokale Dateibestand enthält widersprüchliche Pfade.");
  }

  const supabase = await ensureSupabaseClient();
  const workflowAdminKey = await getWorkflowAdminKey().catch((error: unknown) => {
    logger.warn("[buildStartService] getWorkflowAdminKey failed", { error });
    return null;
  });
  const session = await supabase.auth.getSession().catch((error: unknown) => {
    logger.warn("[buildStartService] auth.getSession failed", { error });
    return null;
  });
  const accessToken = session?.data?.session?.access_token ?? null;

  const trimmedAdminKey = String(workflowAdminKey ?? "").trim();
  if (!trimmedAdminKey && !accessToken) {
    throw new Error(buildOperatorPrecheckMessage({ action: "Build-Start", reason: "missing_jwt" }));
  }
  if (!trimmedAdminKey && accessToken && !hasLikelyAllowedOperatorRoleForUiPrecheck(accessToken)) {
    throw new Error(buildOperatorPrecheckMessage({ action: "Build-Start", reason: "invalid_role" }));
  }

  const readHead = deps?.getBranchHeadSha ?? getBranchHeadSha;
  const readBuildBranchSha = async () => {
    const sha = (await readHead(parsedRepo.owner, parsedRepo.repo, buildBranch)).trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Build blockiert: GitHub-Commit konnte nicht verifiziert werden.");
    return sha;
  };
  const initialHead = await readBuildBranchSha();
  const syncState = await getRepoSyncState({
    linkedRepo: githubRepo,
    linkedBranch: buildBranch,
    projectId: project.id,
    remoteHeadSha: initialHead,
    files: canonicalOpsFiles,
    storageGetItem: deps?.storageGetItem,
  });
  assertCurrentProject();

  let finalHead = initialHead;
  if (syncState === "out_of_sync") {
    const pushed = await pushFilesToRepoAdvanced(parsedRepo.owner, parsedRepo.repo, canonicalOpsFiles, {
      branch: buildBranch,
      expectedHeadSha: initialHead,
      assertContext: assertCurrentProject,
    });
    const comparison = await compareLocalFilesWithRepo({
      owner: parsedRepo.owner, repo: parsedRepo.repo, branch: buildBranch,
      localFiles: canonicalOpsFiles, maxLocalFiles: 200,
    });
    finalHead = comparison.remoteSha;
    if (!pushed || pushed.commitSha !== finalHead) {
      throw new Error("Build blockiert: Der Branch wurde während der Synchronisierung geändert.");
    }
    assertCurrentProject();
    const fullSync = !comparison.isPartial && comparison.modified === 0 && comparison.localOnly === 0 && comparison.remoteOnly === 0;
    await markRepoSyncSignature({
      linkedRepo: githubRepo,
      linkedBranch: buildBranch,
      projectId: project.id,
      remoteSha: finalHead,
      partial: !fullSync,
      files: canonicalOpsFiles,
      storageSetItem: deps?.storageSetItem,
    });
    if (!fullSync) {
      throw new Error("Build blockiert: Der vollständige Dateiabgleich nach dem Push fehlt.");
    }
  } else if (syncState !== "in_sync") {
    throw new Error("Build blockiert: Sync-Status lokal↔Repo ist unklar. Bitte entsprechend abgleichen und erneut starten.");
  }

  const approval = await assertBuildReadiness(project, deps, {
    projectFiles: canonicalOpsFiles,
    expectedCommitSha: finalHead,
  });
  const approvedCommitSha = approval.snapshot.sha;
  const invokeOpts: { body: Record<string, string>; headers?: Record<string, string> } = {
    body: { githubRepo, buildProfile: profile, branch: buildBranch, approvedCommitSha, requestId: uuidv4() },
    headers: await buildEdgeOwnerAuthHeaders({
      action: "Build-Start",
      userJwt: trimmedAdminKey && !hasLikelyAllowedOperatorRoleForUiPrecheck(accessToken) ? null : accessToken,
      adminKey: trimmedAdminKey || null,
      contentType: "application/json",
    }),
  };

  assertCurrentProject();
  const { data, error } = await supabase.functions.invoke(
    SUPABASE_EDGE_FUNCTIONS.TRIGGER_EAS_BUILD,
    invokeOpts,
  );

  if (error) throw error;

  const payload = asEdgeBuildInvokePayload(data);

  // Some edge functions might respond with HTTP 200 but an error-shaped payload.
  // Normalize that to a thrown error so the UI shows the real reason (instead of 'no job id').
  if (payload?.ok === false) {
    const msg = payload.error || (payload.details?.message ? String(payload.details.message) : "Unbekannter Fehler");
    throw new Error(msg);
  }

  const jobId: string | null =
    normalizeBuildJobId(payload?.jobId) ??
    normalizeBuildJobId(payload?.job_id) ??
    normalizeBuildJobId(payload?.job?.id);

  if (!jobId) {
    throw new Error(
      `${SUPABASE_EDGE_FUNCTIONS.TRIGGER_EAS_BUILD} lieferte keine gueltige Job-ID (positive numerische ID erwartet) zurueck.`,
    );
  }

  if (payload?.approvedCommitSha !== approvedCommitSha) {
    throw new Error("Build-Antwort enthält keinen Nachweis für den freigegebenen Commit.");
  }
  return {
    jobId,
    githubRepo,
    branch: buildBranch,
    buildProfile: profile,
    sourceCommitSha: approvedCommitSha,
    dispatchStatus: payload.dispatchStatus === "queued" || payload.dispatchStatus === "building" ? "queued" : "dispatch_unknown",
  };
}
