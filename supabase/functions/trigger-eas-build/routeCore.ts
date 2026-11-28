import { handleCors, jsonResponse, errorResponse } from "../_shared/cors.ts";
import {
  getRequestRateLimitSubject,
  getServiceRoleKey,
  getSupabaseUrl,
  rateLimit,
  requireDurableRateLimit,
} from "../_shared/auth.ts";
import {
  isParsedJsonBodyError,
  parseJsonBody,
  validateTriggerBuildRequest,
} from "../_shared/validation.ts";
import {
  getGithubToken,
  isAllowedGitRef,
  isAllowedGithubRepo,
} from "../_shared/github.ts";
import { requireBuildRouteAuth } from "../_shared/buildRouteAuth.ts";
import { sanitizeErrorText } from "../_shared/errorSanitization.ts";
import { runTriggerBuildFlow } from "./flow.ts";

type DbResult<T> = { data: T | null; error: { code?: string } | null };
type LookupQuery = {
  eq(field: string, value: string): LookupQuery;
  in(field: string, values: string[]): LookupQuery;
  maybeSingle(): PromiseLike<DbResult<Record<string, unknown>>>;
};
type UpdateQuery = {
  eq(field: string, value: string | number): UpdateQuery;
} & PromiseLike<DbResult<unknown>>;
type SupabaseClientContract = {
  from(table: string): {
    insert(row: Record<string, unknown>): {
      select(columns: string): { single(): PromiseLike<DbResult<Record<string, unknown>>> };
    };
    select(columns: string): LookupQuery;
    update(patch: Record<string, unknown>): UpdateQuery;
  };
};

type TriggerBuildRouteDeps = {
  createSupabaseClient: (url: string, key: string) => SupabaseClientContract;
  githubDispatch: (params: { githubRepo: string; payload: Record<string, unknown> }) => Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
  }>;
  resolveCommitShaBestEffort: (githubRepo: string, branch: string) => Promise<string | null>;
};

function isTriggerValidationError(
  result: ReturnType<typeof validateTriggerBuildRequest>,
): result is Extract<ReturnType<typeof validateTriggerBuildRequest>, { ok: false }> {
  return !result.ok;
}

export async function handleTriggerEasBuildRequest(
  req: Request,
  deps: TriggerBuildRouteDeps,
): Promise<Response> {
  const cors = handleCors(req);
  if (cors) return cors;

  try {
    const auth = await requireBuildRouteAuth(req, "trigger-eas-build");
    if (auth.guard) return auth.guard;
    const actor = auth.actor;
    if (!actor) return errorResponse("Unauthorized", req, 401);
    const rateLimitSubject = getRequestRateLimitSubject(req, actor, { preferActor: true });

    const durableRl = await requireDurableRateLimit(req, {
      scope: "trigger-eas-build",
      subject: rateLimitSubject,
      max: 10,
      windowMs: 60_000,
    });
    if (durableRl) return durableRl;

    const rl = rateLimit(req, "trigger-eas-build", 10, 10_000, rateLimitSubject);
    if (rl) return rl;

    const parsed = await parseJsonBody(req, 200_000);
    if (isParsedJsonBodyError(parsed)) return errorResponse(parsed.error, req, 400);

    const validation = validateTriggerBuildRequest(parsed.body);
    if (isTriggerValidationError(validation)) {
      return errorResponse("Invalid request", req, 400, validation.errors);
    }

    const { githubRepo: rawRepo, buildProfile, branch, approvedCommitSha, requestId } = validation.data!;
    const githubRepo = rawRepo.toLowerCase();
    if (!isAllowedGithubRepo(githubRepo) || !isAllowedGitRef(branch)) {
      return errorResponse("Repository or branch is not allowed", req, 403);
    }
    const supabaseUrl = getSupabaseUrl();
    const serviceRoleKey = getServiceRoleKey(req);
    if (!supabaseUrl || !serviceRoleKey || !getGithubToken()) {
      return errorResponse("Missing required server env", req, 500);
    }

    const supabase = deps.createSupabaseClient(supabaseUrl, serviceRoleKey);
    const selection = {
      owner_actor: actor,
      github_repo: githubRepo,
      build_profile: buildProfile,
      branch,
      approved_commit_sha: approvedCommitSha,
    };
    const flow = await runTriggerBuildFlow(
      { githubRepo, buildProfile, branch, approvedCommitSha, requestId },
      {
        resolveCommitSha: deps.resolveCommitShaBestEffort,
        reserveBuildJob: async () => {
          const table = supabase.from("build_jobs");
          let result = await table.insert({
            ...selection,
            request_id: requestId,
            status: "dispatching",
          }).select("id,status").single();
          const created = !result.error;
          if (result.error?.code === "23505") {
            const bySelection = () => table.select("id,status")
              .eq("owner_actor", actor)
              .eq("github_repo", githubRepo)
              .eq("branch", branch)
              .eq("build_profile", buildProfile)
              .eq("approved_commit_sha", approvedCommitSha);
            result = await bySelection().eq("request_id", requestId).maybeSingle();
            if (!result.data && !result.error) {
              result = await bySelection().in("status", ["dispatching", "dispatch_unknown", "queued", "building"]).maybeSingle();
            }
          }
          const jobId = Number(result.data?.id);
          if (result.error || !Number.isSafeInteger(jobId) || jobId <= 0 || typeof result.data?.status !== "string") {
            throw new Error("Build job reservation could not be verified");
          }
          return { id: jobId, status: result.data.status, created };
        },
        dispatchBuild: deps.githubDispatch,
        finishDispatch: async (id, patch) => {
          const result = await supabase.from("build_jobs").update(patch).eq("id", id).eq("status", "dispatching");
          if (result.error) throw new Error("Build dispatch status could not be saved");
        },
      },
    );

    if (flow.ok === false) return errorResponse(flow.error, req, flow.status);

    return jsonResponse({
      ok: true,
      jobId: flow.jobId,
      githubRepo,
      branch,
      buildProfile,
      approved_commit_sha: approvedCommitSha,
      status: flow.status,
    }, req, 200);
  } catch (e: unknown) {
    return errorResponse("Unexpected error", req, 500, {
      message: sanitizeErrorText(e instanceof Error ? e.message : String(e)),
    });
  }
}
