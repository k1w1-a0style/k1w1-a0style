// project/services/buildPollingService.ts
// Centralized build status polling (single source of truth)
//
// Notes:
// - Normalizes HTTP and JSON-parse errors into a simple result type.
// - Network/timeout errors are thrown (so callers can handle retry/backoff).

import { hasLikelyAllowedOperatorRoleForUiPrecheck } from "../../lib/auth/operatorJwt";
import { getWorkflowAdminKey } from "../../infra/github/githubService";
import { fetchWithTimeout as sharedFetchWithTimeout } from "../../lib/network/fetchWithTimeout";
import { mapBuildStatus } from "../../lib/buildStatusMapper";
import { getSupabaseEdgeUrl, SUPABASE_URL_MISSING_ERROR } from '../../lib/supabaseEdge';
import { ensureSupabaseClient } from "../../lib/supabase";
import { SUPABASE_EDGE_FUNCTIONS } from "../../shared/constants/supabase";
import type { BuildStatus, BuildStatusDetails } from "../../shared/types/build";
import { logger } from "../../lib/logger";
import { buildOperatorPrecheckMessage } from "../../lib/auth/operatorContract";
import { buildEdgeOwnerAuthHeaders } from "../../lib/edgeOwnerAuthHeaders";

// Invariant marker phrases for operator-provisioning contract checks:
// "JWT role=build_admin (oder service_role fuer Server-Caller)"
// "ausserhalb dieses Repos per Supabase-User-Claim vergeben"
// "Normale eingeloggte Nutzer ohne extern provisionierten build_admin-Claim sind fuer diesen Operator-Flow fail-closed blockiert."

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export type PollBuildResult =
  | {
      ok: true;
      status: BuildStatus;
      details: BuildStatusDetails;
      raw: unknown;
    }
  | {
      ok: false;
      error: string;
      retryable: boolean;
      statusCode?: number;
      raw?: unknown;
    };

export { fetchWithTimeout } from "../../lib/network/fetchWithTimeout";


function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function extractErrorMessage(json: unknown, statusCode: number): string {
  const obj = asRecord(json);
  return readString(obj, "error") ?? `HTTP ${statusCode}`;
}

function resolvePollingRetryability(params: {
  statusCode?: number;
  error: string;
}): boolean {
  const message = params.error.toLowerCase();
  if (
    message.includes("missing_jwt") ||
    message.includes("workflow-admin-key fehlt") ||
    message.includes("workflow admin key fehlt")
  ) {
    return false;
  }
  if (params.statusCode === 401 || params.statusCode === 403) {
    return false;
  }
  return true;
}

export function isFinalStatus(status: BuildStatus): boolean {
  return ["success", "failed", "error"].includes(status);
}

export async function pollBuildStatusOnce(
  jobId: string,
  opts?: { timeoutMs?: number },
): Promise<PollBuildResult> {
  const edgeUrl = await getSupabaseEdgeUrl();
  if (!edgeUrl) {
    return {
      ok: false,
      error: SUPABASE_URL_MISSING_ERROR,
      retryable: false,
    };
  }
  const supabase = await ensureSupabaseClient();
  const workflowAdminKey = await getWorkflowAdminKey().catch((error: unknown) => {
    logger.warn("[buildPollingService] getWorkflowAdminKey failed", { error });
    return null;
  });
  const session = await supabase.auth.getSession().catch((error: unknown) => {
    logger.warn("[buildPollingService] auth.getSession failed", { error });
    return null;
  });
  const accessToken = session?.data?.session?.access_token ?? null;

  const trimmedAdminKey = String(workflowAdminKey ?? "").trim();
  if (!trimmedAdminKey && !accessToken) {
    return { ok: false, error: buildOperatorPrecheckMessage({ action: "Build-Status", reason: "missing_jwt" }), retryable: false };
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const res = await sharedFetchWithTimeout(`${edgeUrl}/${SUPABASE_EDGE_FUNCTIONS.CHECK_EAS_BUILD}`, {
    method: "POST",
    headers: await buildEdgeOwnerAuthHeaders({
      action: "Build-Status",
      userJwt: trimmedAdminKey && !hasLikelyAllowedOperatorRoleForUiPrecheck(accessToken) ? null : accessToken,
      adminKey: trimmedAdminKey || null,
      contentType: "application/json",
    }),
    body: JSON.stringify({ jobId }),
    timeoutMs,
    timeoutMessage: "Request timeout - Keine Antwort vom Server",
  });

  let json: unknown = null;
  try {
    json = await res.json();
  } catch (e) {
    logger.warn("[buildPollingService] JSON Parse fehlgeschlagen", { err: e });
    return { ok: false, error: "Ungültige Server-Antwort", retryable: true, statusCode: res.status };
  }

  const responseObject = asRecord(json);
  if (!res.ok || !responseObject || responseObject.ok === false) {
    const error = extractErrorMessage(json, res.status);
    return {
      ok: false,
      error,
      retryable: resolvePollingRetryability({
        statusCode: res.status,
        error,
      }),
      statusCode: res.status,
      raw: json,
    };
  }

  // Backwards-compat: support newer and older response shapes
  const dataRecord = asRecord(responseObject.data);
  const job = asRecord(responseObject.job) ?? asRecord(dataRecord?.job) ?? null;

  const rawStatus: string | undefined =
    readString(job, "status") ??
    readString(responseObject, "status") ??
    readString(responseObject, "job_status") ??
    undefined;

  const mapped = mapBuildStatus(rawStatus);

  const runIdRaw =
    job?.github_run_id ??
    responseObject.runId ??
    responseObject.run_id ??
    responseObject.github_run_id ??
    null;

  const runId: number | null =
    typeof runIdRaw === "number"
      ? runIdRaw
      : typeof runIdRaw === "string" && /^\d+$/.test(runIdRaw)
        ? Number(runIdRaw)
        : null;

  const urls = asRecord(job?.urls) ?? asRecord(responseObject.urls) ?? null;
  const htmlUrl =
    readString(urls, "githubRun") ??
    readString(urls, "html") ??
    readString(urls, "run") ??
    readString(urls, "runUrl");
  const artifactsUrl = readString(urls, "artifacts") ?? readString(urls, "artifact");

  const buildUrl =
    readString(urls, "buildUrl") ??
    readString(job, "build_url") ??
    readString(responseObject, "build_url") ??
    readString(responseObject, "buildUrl") ??
    null;

  const downloadUrl =
    readString(job, "download_url") ??
    readString(responseObject, "download_url") ??
    readString(responseObject, "downloadUrl") ??
    null;

  const sourceCommitSha =
    readString(job, "source_commit_sha") ??
    readString(responseObject, "source_commit_sha") ??
    readString(dataRecord, "source_commit_sha") ??
    null;

  const errorMessage =
    readString(job, "error_message") ??
    readString(responseObject, "error_message") ??
    readString(dataRecord, "error_message") ??
    readString(job, "error") ??
    readString(responseObject, "error") ??
    readString(dataRecord, "error") ??
    null;

  const details: BuildStatusDetails = {
    jobId,
    status: mapped,
    urls: {
      html: htmlUrl,
      artifacts: artifactsUrl,
      // Priority: direct download_url → artifacts page → EAS build url
      buildUrl:
        (typeof downloadUrl === "string" && downloadUrl.trim() ? downloadUrl : null) ??
        (typeof artifactsUrl === "string" && artifactsUrl.trim() ? artifactsUrl : null) ??
        (typeof buildUrl === "string" && buildUrl.trim() ? buildUrl : null) ??
        null,
    },
    raw: json,
    runId: runId ?? null,
    sourceCommitSha,
    errorMessage: errorMessage ?? undefined,
    dispatchUnconfirmed: rawStatus === "dispatching" || rawStatus === "dispatch_unknown",
  };

  return {
    ok: true,
    status: mapped,
    details,
    raw: json,
  };
}
