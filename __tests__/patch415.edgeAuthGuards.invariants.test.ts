import fs from "fs";
import path from "path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

describe("patch415 edge auth guard invariants", () => {
  const sharedAuth = "supabase/functions/_shared/auth.ts";
  const workflowScoped = [
    "supabase/functions/_shared/buildRouteAuth.ts",
    "supabase/functions/github-workflow-dispatch/index.ts",
    "supabase/functions/github-workflow-runs/index.ts",
    "supabase/functions/github-workflow-logs/index.ts",
    "supabase/functions/github-run-artifact-json/index.ts",
  ];
  it("defines the scoped edge auth guard and fails closed without configured route secrets", () => {
    const src = read(sharedAuth);
    const scoped = read("supabase/functions/_shared/auth/scoped.ts");
    const jwt = read("supabase/functions/_shared/auth/jwt.ts");
    expect(src).toContain('export type { ScopedEdgeAuthConfig, OwnerOrJwtAuthResult } from "./auth/scoped.ts";');
    expect(src).toContain('requireScopedEdgeAuth');
    expect(jwt).toContain('export const WORKFLOW_OPERATOR_ALLOWED_ROLES = ["service_role", "build_admin"] as const;');
    expect(jwt).toContain('export const AI_OPERATOR_ALLOWED_ROLES = ["service_role", "build_admin"] as const;');
    expect(jwt).toContain("export async function requireWorkflowOperatorJwtRole(req: Request, scope: string): Promise<Response | null> {");
    expect(jwt).toContain("export async function requireAiOperatorJwtRole(req: Request, scope: string): Promise<Response | null> {");
    expect(scoped).toContain('"Missing required auth secrets for this Edge Function."');
    expect(scoped).toContain('"Unauthorized: missing authentication header."');
    expect(scoped).toContain('accepted.push("x-k1w1-admin-key")');
  });

  it("moves workflow-facing edge functions onto scoped workflow admin+JWT secrets", () => {
    for (const rel of workflowScoped) {
      const src = read(rel);
      expect(src.includes("requireOwnerOrJwtAuth") || src.includes("requireScopedEdgeAuth")).toBe(true);
      expect(src).toContain('adminSecretEnv: "K1W1_EDGE_WORKFLOW_ADMIN_KEY"');
      expect(src).not.toContain("ciBearerSecretEnv:");
      expect(src).not.toContain("isScopedCiBearerRequest(");
      expect(src.includes("requireJwtRoleWithVerifiedActor:") || src.includes("requireWorkflowOperatorJwtRoleWithVerifiedActor(req,") || src.includes("requireWorkflowOperatorJwtRole(req,")).toBe(true);
      if (rel.includes("github-workflow-dispatch/index.ts")) {
        expect(src).not.toContain("resolveVerifiedJwtActor");
      }
      expect(src).not.toContain("const auth = requireAdminKey(req);");
      expect(src).not.toContain("const authError = requireAdminKey(req);");
    }
    for (const route of ["trigger-eas-build", "check-eas-build"]) {
      expect(read(`supabase/functions/${route}/routeCore.ts`)).toContain(`requireBuildRouteAuth(req, "${route}")`);
    }
  });

  it("keeps android-keystore-export on a scoped admin-only route secret", () => {
    const src = read("supabase/functions/android-keystore-export/index.ts");
    expect(src).toContain("requireOwnerOrJwtAuth(req, {");
        expect(src).toContain('adminSecretEnv: "K1W1_EDGE_ANDROID_KEYSTORE_EXPORT_ADMIN_KEY"');
    expect(src).toContain("requireJwtRoleWithVerifiedActor: requireServiceRoleJwtWithVerifiedActor");
    expect(src).not.toContain("requireAdminKeyOrServiceRoleBearer");
  });

  it("keeps android-keystore-generate on the shared server-side service-role lookup", () => {
    const src = read("supabase/functions/android-keystore-generate/index.ts");
    const helpers = read("supabase/functions/android-keystore-generate/helpers.ts");
    expect(helpers).toContain("requireScopedEdgeAuth");
    expect(helpers).toContain("requirePrivilegedOperatorJwtRoleWithVerifiedActor");
    expect(src).toContain("const serviceKey = getServiceRoleKey(req);");
    expect(src).toContain("const supabaseUrl = getSupabaseUrl();");
    expect(src).toContain("const masterKey = getSigningMasterKey();");
    expect(src).not.toContain('Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")');
    expect(src).not.toContain('Deno.env.get("SUPABASE_URL")');
    expect(src).not.toContain('Deno.env.get("SIGNING_MASTER_KEY")');
    expect(src).toContain("requireOwnerOrJwtAuth(req, {");
    expect(src).toContain('adminSecretEnv: "K1W1_EDGE_ANDROID_KEYSTORE_EXPORT_ADMIN_KEY"');
        expect(src).toContain("requireJwtRoleWithVerifiedActor: requirePrivilegedOperatorJwtRoleWithVerifiedActor");
  });

  it("keeps keystore wizard routes on scoped secret + privileged JWT roles", () => {
    const generateSrc = read("supabase/functions/android-keystore-generate/index.ts");
    const statusSrc = read("supabase/functions/android-keystore-status/index.ts");
    for (const src of [generateSrc, statusSrc]) {
      expect(src).toContain("requireOwnerOrJwtAuth(req, {");
      expect(src).toContain('adminSecretEnv: "K1W1_EDGE_ANDROID_KEYSTORE_EXPORT_ADMIN_KEY"');
      expect(src).not.toContain("requireAdminKey(req)");
      expect(src).not.toContain("requireAdminKeyOrServiceRoleBearer");
    }
    expect(generateSrc).toContain("requireJwtRoleWithVerifiedActor: requirePrivilegedOperatorJwtRoleWithVerifiedActor");
    expect(statusSrc).toContain("requireJwtRoleWithVerifiedActor: requirePrivilegedOperatorJwtRoleWithVerifiedActor");
    expect(read("supabase/functions/android-keystore-generate/index.ts")).toContain("requireDurableRateLimit(req, {");
  });

  it("documents workflow and keystore routes with their scoped secrets", () => {
    const edgeStatus = read("docs/EDGE_FUNCTIONS_STATUS.md");
    expect(edgeStatus).toContain("K1W1_EDGE_WORKFLOW_ADMIN_KEY");
    expect(edgeStatus).toContain("K1W1_EDGE_ANDROID_KEYSTORE_EXPORT_ADMIN_KEY");
    expect(edgeStatus).toContain("`github-workflow-dispatch`");
    expect(edgeStatus).toContain("`android-keystore-export`");
  });

  it("keeps save_preview on verified JWT", () => {
    const previewSrc = read("supabase/functions/save_preview/index.ts");
    expect(previewSrc).toContain("requireJwtRoleWithVerifiedActor: requireVerifiedJwtWithActor");
    expect(previewSrc).not.toContain("requireScopedEdgeAuth(req, {");
    expect(previewSrc).not.toContain('x-k1w1-admin-key');
  });

  it("moves k1w1-handler onto operator JWT auth without local legacy key coupling", () => {
    const src = read("supabase/functions/k1w1-handler/index.ts");
    const helpers = read("supabase/functions/k1w1-handler/helpers.ts");
    const cfg = read("supabase/config.toml");
    expect(src).not.toContain("requireScopedEdgeAuth(req, {");
    expect(src).not.toContain('x-k1w1-admin-key');
    expect(src).toContain('const jwtActorGuard = await requireAiOperatorJwtRoleWithVerifiedActor(req, "k1w1-handler")');
    expect(helpers).toContain("requireAiOperatorJwtRoleWithVerifiedActor");
    expect(cfg).toContain("[functions.k1w1-handler]");
    expect(cfg).toContain("verify_jwt = true");
  });
});
