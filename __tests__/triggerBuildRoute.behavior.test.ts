import { handleTriggerEasBuildRequest } from "../supabase/functions/trigger-eas-build/routeCore";
import { __resetLocalRateLimitForTests } from "../supabase/functions/_shared/auth";

const SHA = "a".repeat(40);
const requestPayload = {
  githubRepo: "owner/repo",
  buildProfile: "preview",
  branch: "feature/x",
  approvedCommitSha: SHA,
  requestId: "45b3ec4b-5c87-462d-9168-24098eb0a96a",
};

function makeRequest(body = requestPayload, authHeaders: Record<string, string> = { authorization: "Bearer service-role" }) {
  return new Request("http://localhost/trigger", {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders },
    body: JSON.stringify(body),
  });
}

function dependencies() {
  const patch = jest.fn();
  const insert = jest.fn(() => ({
    select: () => ({ single: async () => ({ data: { id: 123, status: "dispatching" }, error: null }) }),
  }));
  const dispatch = jest.fn(async () => ({ ok: true, status: 204, bodyText: "" }));
  return {
    insert,
    patch,
    deps: {
      createSupabaseClient: () => ({
        from: () => ({
          insert,
          select: () => { throw new Error("Unexpected duplicate lookup"); },
          update: (fields: Record<string, unknown>) => {
            patch(fields);
            const query = Object.assign(Promise.resolve({ data: null, error: null }), { eq: () => query });
            return query;
          },
        }),
      }),
      resolveCommitShaBestEffort: jest.fn(async (): Promise<string | null> => SHA),
      githubDispatch: dispatch,
    },
  };
}

describe("trigger-eas-build route behavior", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    __resetLocalRateLimitForTests();
    process.env.K1W1_EDGE_WORKFLOW_ADMIN_KEY = "admin-secret";
    process.env.K1W1_SUPABASE_URL = "https://example.supabase.co";
    process.env.K1W1_SUPABASE_SERVICE_ROLE_KEY = "service-role";
    process.env.K1W1_SUPABASE_ANON_KEY = "anon-key";
    process.env.GITHUB_TOKEN = "gh-token";
    process.env.K1W1_ALLOWED_GITHUB_REPOS = "owner/repo";
    process.env.K1W1_ALLOWED_REF_REGEX = "^(main|feature/.+)$";
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/rest/v1/rpc/enforce_edge_rate_limit")) {
        return new Response(JSON.stringify({ allowed: true, current_count: 1 }), { status: 200 });
      }
      return new Response("not authorized", { status: 401 });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("blocks unverifiable remote head without creating a build job", async () => {
    const { deps, insert } = dependencies();
    deps.resolveCommitShaBestEffort.mockResolvedValue(null);
    expect((await handleTriggerEasBuildRequest(makeRequest(), deps)).status).toBe(502);
    expect(insert).not.toHaveBeenCalled();
    expect(deps.githubDispatch).not.toHaveBeenCalled();
  });

  it("enforces repository and branch policy before querying GitHub", async () => {
    const { deps } = dependencies();
    expect((await handleTriggerEasBuildRequest(makeRequest({ ...requestPayload, githubRepo: "other/repo" }), deps)).status).toBe(403);
    expect((await handleTriggerEasBuildRequest(makeRequest({ ...requestPayload, branch: "develop" }), deps)).status).toBe(403);
    expect(deps.resolveCommitShaBestEffort).not.toHaveBeenCalled();
  });

  it("pins the commit and records acceptance for a scoped admin with anon bearer", async () => {
    const { deps, insert, patch } = dependencies();
    const response = await handleTriggerEasBuildRequest(makeRequest(requestPayload, {
      authorization: "Bearer anon-key",
      "x-k1w1-admin-key": "admin-secret",
    }), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ jobId: 123, approved_commit_sha: SHA, status: "queued" });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ owner_actor: "scoped_admin", approved_commit_sha: SHA, status: "dispatching" }));
    expect(deps.githubDispatch).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ client_payload: expect.objectContaining({ ref: SHA }) }),
    }));
    expect(patch).toHaveBeenCalledWith({ status: "queued", error_message: null });
  });

  it("rejects an unverified bearer and an anon bearer without the scoped key", async () => {
    const { deps } = dependencies();
    for (const token of ["invalid-jwt", "anon-key"]) {
      const response = await handleTriggerEasBuildRequest(makeRequest(requestPayload, { authorization: "Bearer " + token }), deps);
      expect(response.status).toBe(401);
    }
    expect(deps.githubDispatch).not.toHaveBeenCalled();
  });
});
