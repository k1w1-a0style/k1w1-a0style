import { buildDispatchFailurePatch, resolveDispatchRef } from "../_shared/buildJobConsistency.ts";

type BuildRequest = {
  githubRepo: string;
  buildProfile: "development" | "preview" | "production";
  branch: string;
  approvedCommitSha: string;
  requestId: string;
};

export type TriggerBuildFlowDeps = {
  resolveCommitSha: (githubRepo: string, branch: string) => Promise<string | null>;
  reserveBuildJob: (input: BuildRequest) => Promise<{ id: number; status: string; created: boolean }>;
  dispatchBuild: (params: {
    githubRepo: string;
    payload: Record<string, unknown>;
  }) => Promise<{ ok: boolean; status: number; bodyText: string }>;
  finishDispatch: (id: number, patch: Record<string, unknown>) => Promise<void>;
};

type TriggerBuildFlowResult =
  | { ok: true; jobId: number; status: string }
  | { ok: false; status: number; error: string };

export async function runTriggerBuildFlow(
  input: BuildRequest,
  deps: TriggerBuildFlowDeps,
): Promise<TriggerBuildFlowResult> {
  const ref = resolveDispatchRef(input.approvedCommitSha);
  const head = await deps.resolveCommitSha(input.githubRepo, input.branch);
  if (!head) return { ok: false, status: 502, error: "GitHub branch could not be verified" };
  if (head.toLowerCase() !== ref) {
    return { ok: false, status: 409, error: "GitHub branch changed after build approval" };
  }

  const reservation = await deps.reserveBuildJob(input);
  if (!reservation.created) return { ok: true, jobId: reservation.id, status: reservation.status };

  const payload = {
    event_type: "trigger-eas-build-pinned",
    client_payload: {
      github_repo: input.githubRepo,
      repo: input.githubRepo,
      branch: input.branch,
      ref,
      build_profile: input.buildProfile,
      buildProfile: input.buildProfile,
      job_id: reservation.id,
      source_commit_sha: ref,
      strict_lockfile: "true",
    },
  };

  let dispatch: Awaited<ReturnType<TriggerBuildFlowDeps["dispatchBuild"]>> | null = null;
  try {
    dispatch = await deps.dispatchBuild({ githubRepo: input.githubRepo, payload });
  } catch {
    // A transport failure leaves acceptance unknown and must not trigger another dispatch.
  }
  if (dispatch && !dispatch.ok && dispatch.status >= 400 && dispatch.status < 500 && dispatch.status !== 408) {
    await deps.finishDispatch(reservation.id, buildDispatchFailurePatch({ statusCode: dispatch.status }));
    return { ok: false, status: 502, error: "GitHub dispatch rejected" };
  }

  const status = dispatch?.ok ? "queued" : "dispatch_unknown";
  try {
    await deps.finishDispatch(reservation.id, {
      status,
      error_message: status === "dispatch_unknown" ? "GitHub dispatch acceptance could not be verified." : null,
    });
  } catch {
    return { ok: true, jobId: reservation.id, status: "dispatch_unknown" };
  }
  return { ok: true, jobId: reservation.id, status };
}
