import { handleCheckEasBuildRequest } from "../supabase/functions/check-eas-build/routeCore";

function makeJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `x.${encoded}.y`;
}

function makeRequest(jobId = 42): Request {
  return new Request("http://localhost/check", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer service-role",
      "x-forwarded-for": "198.51.100.8, 10.0.0.1",
    },
    body: JSON.stringify({ jobId }),
  });
}

const baseJob = {
  id: 42,
  status: "queued",
  github_repo: "owner/repo",
  branch: "main",
  github_run_id: 111,
  error_message: null,
};

describe("check-eas-build route behavior", () => {
  const realFetch = global.fetch;

  beforeEach(() => {
    process.env.K1W1_EDGE_WORKFLOW_ADMIN_KEY = "admin-secret";
    process.env.K1W1_SUPABASE_URL = "https://example.supabase.co";
    process.env.K1W1_SUPABASE_SERVICE_ROLE_KEY = "service-role";
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
    process.env.K1W1_TRUSTED_PROXY_HOPS = "1";
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/v1/user")) {
        return new Response(JSON.stringify({ role: "service_role" }), { status: 200 });
      }
      if (url.includes("/rest/v1/rpc/enforce_edge_rate_limit")) {
        return new Response(JSON.stringify({ allowed: true, current_count: 1 }), { status: 200 });
      }
      return new Response("not-found", { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  function depsFor(
    job: Record<string, unknown>,
    onUpdate?: (patch: Record<string, unknown>) => void,
    updateResult?: { error?: unknown },
  ) {
    let storedJob = { ...job };
    return {
      createSupabaseClient: () => ({
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: storedJob, error: null }),
            }),
          }),
          update: (patch: Record<string, unknown>) => {
            const query = Object.assign(Promise.resolve().then(() => {
              onUpdate?.(patch);
              if (!updateResult?.error) storedJob = { ...storedJob, ...patch };
              return updateResult ?? {};
            }), { eq: () => query });
            return query;
          },
        }),
      }),
    };
  }

  it("returns DB status with truthful degraded metadata when GitHub lookup throws", async () => {
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: null,
        runStatus: null,
        runConclusion: null,
        upstream_error: "github_lookup_failed",
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.status).toBe("queued");
    expect(payload.reconciliation).toEqual({
      attempted: true,
      reconciled: false,
      upstream_status: null,
      upstream_error: "github_lookup_failed",
    });
  });

  it("reports attempted/non-OK without fake reconciliation", async () => {
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 502,
        runStatus: null,
        runConclusion: null,
        upstream_error: null,
      }),
    });
    const payload = await response.json();
    expect(payload.status).toBe("queued");
    expect(payload.reconciliation.reconciled).toBe(false);
    expect(payload.reconciliation.upstream_status).toBe(502);
  });

  it("reports attempted OK but non-terminal run without reconcile", async () => {
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 200,
        runStatus: "in_progress",
        runConclusion: null,
        upstream_error: null,
      }),
    });
    const payload = await response.json();
    expect(payload.status).toBe("queued");
    expect(payload.reconciliation).toEqual({
      attempted: true,
      reconciled: false,
      upstream_status: 200,
      upstream_error: null,
    });
  });

  it("reconciles to terminal GitHub truth when run is completed", async () => {
    const onUpdate = jest.fn();
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob, onUpdate),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 200,
        runStatus: "completed",
        runConclusion: "success",
        upstream_error: null,
      }),
    });
    const payload = await response.json();
    expect(payload.status).toBe("completed");
    expect(payload.reconciliation).toEqual({
      attempted: true,
      reconciled: true,
      upstream_status: 200,
      upstream_error: null,
    });
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
  });

  it("returns reconciled error_message immediately when GitHub reports a failed terminal run", async () => {
    const onUpdate = jest.fn();
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob, onUpdate),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 200,
        runStatus: "completed",
        runConclusion: "failure",
        upstream_error: null,
      }),
    });

    const payload = await response.json();
    expect(payload.status).toBe("error");
    expect(payload.job.error_message).toBe("Reconciled from GitHub terminal state");
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        error_message: "Reconciled from GitHub terminal state",
      }),
    );
  });

  it("does not claim reconcile when DB writeback fails", async () => {
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor(baseJob, undefined, { error: { message: "write failed" } }),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 200,
        runStatus: "completed",
        runConclusion: "failure",
        upstream_error: null,
      }),
    });

    const payload = await response.json();
    expect(payload.status).toBe("queued");
    expect(payload.reconciled_from_github).toBe(false);
    expect(payload.reconciliation.reconciled).toBe(false);
    expect(payload.reconciliation.upstream_error).toContain("reconcile_failed:write failed");
    expect(payload.job.error_message).toBeNull();
  });

  it("does not claim reconcile when DB row is already terminal", async () => {
    const onUpdate = jest.fn();
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor({ ...baseJob, status: "completed" }, onUpdate),
      fetchRunState: async () => ({
        attempted: true,
        upstream_status: 200,
        runStatus: "completed",
        runConclusion: "success",
        upstream_error: null,
      }),
    });
    const payload = await response.json();
    expect(payload.status).toBe("completed");
    expect(payload.reconciliation.reconciled).toBe(false);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("keeps not-attempted metadata truthful when no GitHub linkage exists", async () => {
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor({ id: 42, status: "queued", github_repo: "owner/repo", github_run_id: null }),
      fetchRunState: async () => {
        throw new Error("must not be called");
      },
    });
    const payload = await response.json();
    expect(payload.status).toBe("queued");
    expect(payload.reconciliation).toEqual({
      attempted: false,
      reconciled: false,
      upstream_status: null,
      upstream_error: null,
    });
  });

  it("expires an unclaimed pinned build so it can be retried", async () => {
    const update = jest.fn();
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor({
        ...baseJob,
        status: "dispatch_unknown",
        created_at: new Date(Date.now() - 16 * 60_000).toISOString(),
        approved_commit_sha: "a".repeat(40),
      }, update),
      fetchRunState: async () => { throw new Error("Expiration is based on the atomic claim."); },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "dispatch_expired" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: "dispatch_expired" }));
  });

  it("does not expire a claimed build even if it was queued more than 15 minutes ago", async () => {
    const fetchRunState = jest.fn(async () => ({
      attempted: true, upstream_status: 200, runStatus: "in_progress", runConclusion: null, upstream_error: null,
    }));
    const response = await handleCheckEasBuildRequest(makeRequest(), {
      ...depsFor({
        ...baseJob,
        status: "building",
        created_at: new Date(Date.now() - 16 * 60_000).toISOString(),
        approved_commit_sha: "a".repeat(40),
        source_commit_sha: "a".repeat(40),
      }),
      fetchRunState,
    });
    expect(await response.json()).toMatchObject({ status: "building" });
    expect(fetchRunState).toHaveBeenCalled();
  });

  it("does not disclose a job belonging to a different authenticated operator", async () => {
    const req = new Request("http://localhost/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + makeJwt({ role: "build_admin", sub: "reader" }),
      },
      body: JSON.stringify({ jobId: 42 }),
    });
    const fetchRunState = jest.fn();
    const response = await handleCheckEasBuildRequest(req, {
      ...depsFor({ ...baseJob, owner_actor: "owner" }),
      fetchRunState,
    });
    expect(response.status).toBe(404);
    expect(fetchRunState).not.toHaveBeenCalled();
  });

  it("uses verified JWT actor as durable rate-limit subject when trusted IP is unavailable", async () => {
    const durableSubjects: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/auth/v1/user")) {
        return new Response(JSON.stringify({ id: "verified-user-42", role: "authenticated" }), { status: 200 });
      }
      if (url.includes("/rest/v1/rpc/enforce_edge_rate_limit")) {
        const parsed = typeof init?.body === "string" ? JSON.parse(init.body) as { p_subject?: string } : {};
        durableSubjects.push(parsed.p_subject ?? "");
        return new Response(JSON.stringify({ allowed: true, current_count: 1 }), { status: 200 });
      }
      return new Response("not-found", { status: 404 });
    }) as typeof fetch;

    const req = new Request("http://localhost/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${makeJwt({ role: "authenticated", app_metadata: { role: "build_admin" }, sub: "verified-subject" })}`,
      },
      body: JSON.stringify({ jobId: 42 }),
    });

    const response = await handleCheckEasBuildRequest(req, {
      ...depsFor({ id: 42, status: "queued", owner_actor: "verified-user-42", github_repo: "owner/repo", github_run_id: null }),
      fetchRunState: async () => {
        throw new Error("must not be called");
      },
    });

    expect(response.status).toBe(200);
    expect(durableSubjects).toContain("actor:verified-user-42");
  });
});
