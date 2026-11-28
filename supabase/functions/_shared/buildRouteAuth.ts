import {
  getBearerToken,
  getServiceRoleKey,
  requireOwnerOrJwtAuth,
  requireWorkflowOperatorJwtRoleWithVerifiedActor,
  type OwnerOrJwtAuthResult,
} from "./auth.ts";
import { timingSafeSecretEqual } from "./auth/timingSafe.ts";

export async function requireBuildRouteAuth(req: Request, scope: string): Promise<
  OwnerOrJwtAuthResult | { guard: null; actor: "service_role"; via: "service_role" }
> {
  const serviceKey = getServiceRoleKey(req);
  const bearer = getBearerToken(req);
  if (serviceKey && bearer && timingSafeSecretEqual(bearer, serviceKey)) {
    return { guard: null, actor: "service_role", via: "service_role" };
  }
  return requireOwnerOrJwtAuth(req, {
    scope,
    adminSecretEnv: "K1W1_EDGE_WORKFLOW_ADMIN_KEY",
    requireJwtRoleWithVerifiedActor: requireWorkflowOperatorJwtRoleWithVerifiedActor,
  });
}
