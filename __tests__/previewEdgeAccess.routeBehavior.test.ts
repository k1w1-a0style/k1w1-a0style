import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));

type Handler = (request: Request) => Promise<Response>;
const runtime = globalThis as typeof globalThis & { Deno?: { serve: (handler: Handler) => void } };
const BASE_URL = "https://preview.example.test";
const PAGE_URL = BASE_URL + "/functions/v1/preview_page?transport=fragment";
const PREVIEW_RECORD_ID = "7a9932b5-3978-4c61-997d-4e60cedddbcd";

function readResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function previewRecord(expiresAtMs = Date.now() + 1_800_000) {
  return {
    id: PREVIEW_RECORD_ID,
    name: "Test Preview",
    created_at: new Date(expiresAtMs - 3_600_000).toISOString(),
    expires_at: new Date(expiresAtMs).toISOString(),
    files: { "/App.tsx": { contents: "export default function App() { return null; }" } },
  };
}

function loadHandler(entry: "save" | "page"): Handler {
  const serve = jest.fn<void, [Handler]>();
  runtime.Deno = { serve };
  jest.isolateModules(() => {
    if (entry === "save") {
      require("../supabase/functions/save_preview/index.ts");
    } else {
      require("../supabase/functions/preview_page/index.ts");
    }
  });
  return serve.mock.calls[0][0];
}

function pageRequest(token: string): Request {
  return new Request(PAGE_URL, {
    headers: {
      "cf-ray": "trusted-proxy-fixture",
      "cf-connecting-ip": "203.0.113.9",
      "x-k1w1-preview-secret": token,
    },
  });
}

const allowedRateLimitResponse = () => readResponse([{ allowed: true, current_count: 1, decision: "allowed" }]);

describe("preview Edge routes with an isolated store", () => {
  const savedEnv = process.env;
  const originalDeno = runtime.Deno;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = {
      ...savedEnv,
      K1W1_SUPABASE_URL: BASE_URL,
      K1W1_SUPABASE_SERVICE_ROLE_KEY: "test-role-only",
      PREVIEW_SUPABASE_URL: BASE_URL,
      PREVIEW_SERVICE_ROLE_KEY: "test-preview-role-only",
      K1W1_TRUST_CF_CONNECTING_IP: "1",
    };
  });

  afterEach(() => {
    process.env = savedEnv;
    if (originalDeno) runtime.Deno = originalDeno;
    else delete runtime.Deno;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("creates a fragment token that loads via the stored digest and preserves browser toggles", async () => {
    const record = previewRecord();
    let storedSecret: string | undefined;
    const insert = jest.fn(({ secret }: { secret: string }) => {
      storedSecret = secret;
      return {
        select: () => ({
          single: async () => ({ data: { id: record.id, expires_at: record.expires_at }, error: null }),
        }),
      };
    });
    jest.mocked(createClient).mockReturnValue({ from: () => ({ insert }) } as unknown as ReturnType<typeof createClient>);
    const remote = jest.fn(async (target: RequestInfo | URL) => {
      const url = new URL(String(target));
      if (url.pathname === "/auth/v1/user") return readResponse({ id: "verified-preview-user" });
      if (url.pathname.endsWith("/enforce_edge_rate_limit")) return allowedRateLimitResponse();
      return readResponse(url.searchParams.get("secret") === `eq.${storedSecret}` ? [record] : []);
    });
    global.fetch = remote;

    const createResponse = await loadHandler("save")(new Request(BASE_URL + "/functions/v1/save_preview", {
      method: "POST",
      headers: { Authorization: "Bearer test-session-token" },
      body: JSON.stringify({ files: record.files }),
    }));

    expect(createResponse.status).toBe(200);
    const result = await createResponse.json() as { previewUrl: string };
    const fragment = new URL(result.previewUrl);
    const token = new URLSearchParams(fragment.hash.slice(1)).get("secret") ?? "";
    expect(fragment.searchParams.has("secret")).toBe(false);
    expect(token).toMatch(/^ptk_v2_/);
    const digest = `psh_v2_${createHash("sha256").update(token).digest("base64url")}`;
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ secret: digest }));
    expect(remote.mock.calls.filter(([url]) => String(url).endsWith("/auth/v1/user"))).toHaveLength(1);
    expect(remote).toHaveBeenCalledWith(expect.stringContaining("enforce_edge_rate_limit"), expect.objectContaining({
      body: expect.stringContaining('"p_subject":"actor:verified-preview-user"'),
    }));

    const pageResponse = await loadHandler("page")(pageRequest(token));
    expect(pageResponse.status).toBe(200);
    const page = await pageResponse.text();
    expect(page).toContain(`#secret=${token}`);
    expect(page).not.toContain(digest);

    const read = remote.mock.calls.map(([url]) => new URL(String(url))).find(({ pathname }) => pathname.endsWith("/previews"));
    expect(read?.searchParams.get("secret")).toBe(`eq.${digest}`);
    expect(read?.searchParams.get("select")?.split(",")).not.toContain("secret");
  });

  it("keeps the scoped operator path and rejects an unacknowledged DB insert", async () => {
    process.env.K1W1_SUPABASE_ANON_KEY = "anon-key-test";
    process.env.K1W1_EDGE_WORKFLOW_ADMIN_KEY = "scoped-key-test";
    const insert = jest.fn(() => ({
      select: () => ({ single: async () => ({ data: null, error: null }) }),
    }));
    jest.mocked(createClient).mockReturnValue({ from: () => ({ insert }) } as unknown as ReturnType<typeof createClient>);
    const remote = jest.fn(async () => allowedRateLimitResponse());
    global.fetch = remote;
    jest.spyOn(console, "error").mockImplementation(() => {});

    const response = await loadHandler("save")(new Request(BASE_URL + "/functions/v1/save_preview", {
      method: "POST",
      headers: { Authorization: "Bearer anon-key-test", "x-k1w1-admin-key": "scoped-key-test" },
      body: JSON.stringify({ files: previewRecord().files }),
    }));

    expect(response.status).toBe(502);
    expect(response.headers.get("x-k1w1-preview-error")).toBe("preview_db_error");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith(expect.stringContaining("enforce_edge_rate_limit"), expect.objectContaining({
      body: expect.stringContaining('"p_subject":"actor:scoped_admin"'),
    }));
    await expect(response.json()).resolves.not.toHaveProperty("previewUrl");
  });

  it("denies an unauthenticated preview creation before storage is contacted", async () => {
    const remote = jest.fn();
    global.fetch = remote;
    const client = jest.mocked(createClient);
    client.mockClear();

    const response = await loadHandler("save")(new Request(BASE_URL + "/functions/v1/save_preview", {
      method: "POST",
      body: JSON.stringify({ files: previewRecord().files }),
    }));

    expect(response.status).toBe(401);
    expect(remote).not.toHaveBeenCalled();
    expect(client).not.toHaveBeenCalled();
  });

  it("preserves an unexpired legacy fragment link during the transition", async () => {
    const legacyLinkToken = "psh_v1_" + "a".repeat(43);
    global.fetch = jest.fn(async (target: RequestInfo | URL) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/enforce_edge_rate_limit")) return allowedRateLimitResponse();
      return readResponse(url.searchParams.get("secret") === `eq.${legacyLinkToken}` ? [previewRecord()] : []);
    });

    const response = await loadHandler("page")(pageRequest(legacyLinkToken));
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain(`#secret=${legacyLinkToken}`);
  });

  it("keeps an expired link denied when storage cannot acknowledge cleanup", async () => {
    const expired = previewRecord(Date.now() - 1_000);
    const legacyLinkToken = "psh_v1_" + "a".repeat(43);
    const remote = jest.fn(async (target: RequestInfo | URL, init?: RequestInit) => {
      if (String(target).endsWith("/enforce_edge_rate_limit")) return allowedRateLimitResponse();
      if (init?.method === "DELETE") return new Response(null, { status: 503 });
      return readResponse([expired]);
    });
    global.fetch = remote;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    const response = await loadHandler("page")(pageRequest(legacyLinkToken));
    expect(response.status).toBe(410);
    expect(response.headers.get("x-k1w1-preview-error")).toBe("preview_expired");
    expect(warn).toHaveBeenCalledWith("[preview_page] expired record cleanup failed");
    const deleteCall = remote.mock.calls.find(([, init]) => init?.method === "DELETE");
    const deleteUrl = new URL(String(deleteCall?.[0]));
    expect(deleteUrl.searchParams.get("id")).toBe(`eq.${PREVIEW_RECORD_ID}`);
    expect(deleteUrl.searchParams.get("expires_at")).toBe(`eq.${expired.expires_at}`);
    expect(deleteUrl.searchParams.has("secret")).toBe(false);
  });

  it("distinguishes an unreadable store response from a missing preview", async () => {
    global.fetch = jest.fn(async (target: RequestInfo | URL) => {
      if (String(target).endsWith("/enforce_edge_rate_limit")) return allowedRateLimitResponse();
      return readResponse({ unexpected: true });
    });

    const response = await loadHandler("page")(pageRequest("ptk_v2_" + "a".repeat(43)));
    expect(response.status).toBe(502);
    expect(response.headers.get("x-k1w1-preview-error")).toBe("preview_db_error");
  });
});
