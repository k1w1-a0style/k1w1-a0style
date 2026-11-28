import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import { validateCheckBuildRequest, parseJsonBody, isParsedJsonBodyError } from "../_shared/validation.ts";
import {
  getRequestRateLimitSubject,
  getServiceRoleKey,
  getSupabaseUrl,
  rateLimit,
  requireDurableRateLimit,
} from "../_shared/auth.ts";
import { requireBuildRouteAuth } from "../_shared/buildRouteAuth.ts";
import { isAllowedGithubRepo, isAllowedGitRef } from "../_shared/github.ts";
import { sanitizeErrorText } from "../_shared/errorSanitization.ts";
import { buildReconciliationPatch } from "../_shared/buildJobConsistency.ts";

type StatusUpdateQuery = { eq: (field: string, value: number | string) => StatusUpdateQuery } & PromiseLike<{ error?: unknown }>;

type SupabaseClientContract = {
  from: (table: string) => {
    select: (cols: string) => {
      eq: (field: string, value: number) => { maybeSingle: () => Promise<{ data: unknown; error: unknown }> };
    };
    update: (patch: Record<string, unknown>) => StatusUpdateQuery;
  };
};

type BuildJobRow = {
  id: number;
  status?: string | null;
  github_repo?: string | null;
  github_run_id?: number | string | null;
  owner_actor?: string | null;
  approved_commit_sha?: string | null;
  build_profile?: string | null;
  branch?: string | null;
  build_url?: string | null;
  download_url?: string | null;
  source_commit_sha?: string | null;
  artifact_name?: string | null;
  artifact_sha256?: string | null;
  artifact_size?: number | null;
  error_message?: string | null;
  error?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

type ReconciliationInfo = {
  attempted: boolean;
  reconciled: boolean;
  upstream_status: number | null;
  upstream_error: string | null;
};

type CheckBuildRouteDeps = {
  createSupabaseClient: (url: string, key: string) => SupabaseClientContract;
  discoverRunId?: (params: { githubRepo: string; jobId: number; approvedCommitSha: string; createdAt?: string | null }) =>
    Promise<number | null>;
  fetchRunState: (params: { githubRepo: string; runId: number }) => Promise<{
    attempted: boolean;
    upstream_status: number | null;
    runStatus: string | null;
    runConclusion: string | null;
    upstream_error: string | null;
  }>;
};

function getUnknownErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return String(error);
}

function isValidationError(
  result: ReturnType<typeof validateCheckBuildRequest>,
): result is Extract<ReturnType<typeof validateCheckBuildRequest>, { ok: false }> {
  return !result.ok;
}

export async function handleCheckEasBuildRequest(req: Request, deps: CheckBuildRouteDeps): Promise<Response> {
  const cors = handleCors(req);
  if (cors) return cors;

  try {
    const auth = await requireBuildRouteAuth(req, "check-eas-build");
    if (auth.guard) return auth.guard;
    if (!auth.actor) return errorResponse("Unauthorized", req, 401);
    const rateLimitSubject = getRequestRateLimitSubject(req, auth.actor, { preferActor: true });

    const durableRl = await requireDurableRateLimit(req, {
      scope: "check-eas-build",
      subject: rateLimitSubject,
      max: 30,
      windowMs: 60_000,
    });
    if (durableRl) return durableRl;

    const rl = rateLimit(req, "check-eas-build", 10, 10_000, rateLimitSubject);
    if (rl) return rl;

    const parsed = await parseJsonBody(req, 200_000);
    if (isParsedJsonBodyError(parsed)) return errorResponse(parsed.error, req, 400);

    const validation = validateCheckBuildRequest(parsed.body);
    if (isValidationError(validation)) {
      return errorResponse("Invalid request", req, 400, validation.errors);
    }

    const supabaseUrl = getSupabaseUrl();
    const serviceRoleKey = getServiceRoleKey(req);
    if (!supabaseUrl || !serviceRoleKey) {
      return errorResponse("Missing Supabase env", req, 500, {
        SUPABASE_URL: !!supabaseUrl,
        SERVICE_ROLE: !!serviceRoleKey,
      });
    }

    const supabase = deps.createSupabaseClient(supabaseUrl, serviceRoleKey);
    const { jobId } = validation.data!;
    const jobIdNumber = Number(jobId);
    const res = await supabase.from("build_jobs").select("*").eq("id", jobIdNumber).maybeSingle();

    if (res.error) return errorResponse("DB error", req, 500);
    if (!res.data) return errorResponse("Not found", req, 404, { jobId });

    const job = res.data as BuildJobRow;
    const githubRepo = job.github_repo;
    if (!githubRepo || !isAllowedGithubRepo(githubRepo) || (job.branch && !isAllowedGitRef(job.branch))) {
      return errorResponse("Not found", req, 404);
    }
    const canRead = auth.via === "service_role" || (
      job.owner_actor ? job.owner_actor === auth.actor : auth.via === "admin_key"
    );
    if (!canRead) return errorResponse("Not found", req, 404);

    let effectiveJob = job;
    const reconciliationInfo: ReconciliationInfo = {
      attempted: false, reconciled: false, upstream_status: null, upstream_error: null,
    };
    const active = ["dispatching", "dispatch_unknown", "queued", "building"].includes(job.status ?? "");
    if (active) {
      const saveStatus = async (patch: Record<string, unknown>) => {
        const result = await supabase.from("build_jobs").update(patch).eq("id", job.id).eq("status", job.status ?? "");
        if (result.error) throw new Error(getUnknownErrorMessage(result.error));
        const refreshed = await supabase.from("build_jobs").select("*").eq("id", job.id).maybeSingle();
        if (refreshed.error || !refreshed.data) throw new Error("Build state update could not be verified");
        effectiveJob = refreshed.data as BuildJobRow;
      };
      try {
        const awaitingClaim = ["dispatching", "dispatch_unknown", "queued"].includes(job.status ?? "");
        const reservationAgeMs = job.created_at ? Date.now() - Date.parse(job.created_at) : 0;
        if (job.approved_commit_sha && awaitingClaim && reservationAgeMs >= 15 * 60_000) {
          // The workflow claims the same active status atomically before EAS can start.
          await saveStatus({
            status: "dispatch_expired",
            error_message: "Build runner did not claim the reservation within 15 minutes.",
            completed_at: new Date().toISOString(),
          });
        } else {
          let runId = Number(job.github_run_id) || null;
          if (!runId && job.approved_commit_sha && deps.discoverRunId) {
            reconciliationInfo.attempted = true;
            runId = await deps.discoverRunId({ githubRepo, jobId: job.id, approvedCommitSha: job.approved_commit_sha, createdAt: job.created_at });
          }
          if (runId) {
            const runState = await deps.fetchRunState({ githubRepo, runId });
            reconciliationInfo.attempted ||= runState.attempted;
            reconciliationInfo.upstream_status = runState.upstream_status;
            reconciliationInfo.upstream_error = runState.upstream_error;
            if (!runState.upstream_error && runState.runStatus) {
              const reconciliation = buildReconciliationPatch({
                currentStatus: job.status,
                runStatus: runState.runStatus,
                runConclusion: runState.runConclusion,
                existingErrorMessage: job.status === "dispatch_unknown" ? null : job.error_message,
              });
              const lacksCommitProof = reconciliation?.nextStatus === "completed"
                && job.approved_commit_sha && job.source_commit_sha !== job.approved_commit_sha;
              if (lacksCommitProof) reconciliationInfo.upstream_error = "github_success_without_build_commit_proof";
              if (reconciliation && !lacksCommitProof) {
                await saveStatus({ ...reconciliation.patch, github_run_id: String(runId) });
                reconciliationInfo.reconciled = effectiveJob.status === reconciliation.nextStatus;
              } else if (!job.github_run_id) {
                await saveStatus({
                  status: lacksCommitProof ? "dispatch_unknown" : "queued",
                  github_run_id: String(runId),
                  error_message: lacksCommitProof ? "GitHub run completed without build commit proof." : null,
                });
              }
            }
          } else if (job.created_at && Date.now() - Date.parse(job.created_at) > 120_000 &&
            ["dispatching", "queued"].includes(job.status ?? "")) {
            await saveStatus({
              status: "dispatch_unknown",
              error_message: "No matching GitHub run has been confirmed.",
            });
          }
        }
      } catch (error) {
        reconciliationInfo.upstream_error = "reconcile_failed:" + sanitizeErrorText(getUnknownErrorMessage(error));
      }
    }

    const githubRunUrl = effectiveJob.github_run_id && effectiveJob.github_repo
      ? `https://github.com/${effectiveJob.github_repo}/actions/runs/${effectiveJob.github_run_id}`
      : null;
    const artifactsUrl = githubRunUrl ? `${githubRunUrl}#artifacts` : null;
    const downloadUrl = typeof effectiveJob.download_url === "string" && effectiveJob.download_url.trim() ? effectiveJob.download_url.trim() : null;
    const buildUrl = typeof effectiveJob.build_url === "string" && effectiveJob.build_url.trim() ? effectiveJob.build_url.trim() : null;
    const errorMessageRaw = typeof effectiveJob.error_message === "string" && effectiveJob.error_message.trim()
      ? effectiveJob.error_message.trim()
      : typeof effectiveJob.error === "string" && effectiveJob.error.trim() ? effectiveJob.error.trim() : null;
    const errorMessage = errorMessageRaw ? sanitizeErrorText(errorMessageRaw) : null;
    const sourceCommitSha = typeof effectiveJob.source_commit_sha === "string" && effectiveJob.source_commit_sha.trim()
      ? effectiveJob.source_commit_sha.trim()
      : null;
    const artifact = typeof effectiveJob.artifact_name === "string" && effectiveJob.artifact_name.trim()
      ? {
        name: effectiveJob.artifact_name,
        sha256: typeof effectiveJob.artifact_sha256 === "string" ? effectiveJob.artifact_sha256 : null,
        size: typeof effectiveJob.artifact_size === "number" ? effectiveJob.artifact_size : null,
      }
      : null;
    const urls = {
      html: githubRunUrl,
      githubRun: githubRunUrl,
      artifacts: artifactsUrl,
      buildUrl: downloadUrl ?? artifactsUrl ?? buildUrl,
    };

    return jsonResponse({
      ok: true,
      status: effectiveJob.status ?? null,
      reconciled_from_github: reconciliationInfo.reconciled,
      reconciliation: reconciliationInfo,
      runId: effectiveJob.github_run_id ?? null,
      build_url: buildUrl,
      download_url: downloadUrl,
      source_commit_sha: sourceCommitSha,
      approved_commit_sha: effectiveJob.approved_commit_sha ?? null,
      urls,
      job: {
        id: effectiveJob.id,
        status: effectiveJob.status,
        github_repo: effectiveJob.github_repo ?? null,
        github_run_id: effectiveJob.github_run_id ?? null,
        build_profile: effectiveJob.build_profile ?? null,
        branch: effectiveJob.branch ?? null,
        build_url: buildUrl,
        download_url: downloadUrl,
        source_commit_sha: sourceCommitSha,
        urls,
        artifact,
        error_message: errorMessage,
        created_at: effectiveJob.created_at ?? null,
        updated_at: effectiveJob.updated_at ?? null,
      },
    }, req, 200);
  } catch (e: unknown) {
    return errorResponse("Unexpected error", req, 500, {
      message: sanitizeErrorText(e instanceof Error ? e.message : String(e)),
    });
  }
}
