import { ciLiteSnapshotKeyForSelection, diagnosticReadinessRecordKeyForSelection } from "../storageKeys";
import { markRepoSyncSignature } from "../repoSyncOrchestration";
import { getCanonicalProjectFilesForOps } from "../getMaterializedProjectFiles";
import { makeProjectData, makeProjectFile } from "../../__tests__/helpers/projectTestHelpers";
import { buildDiagnosticReadinessRecord, computeDiagnosticProjectFingerprint } from "../diagnosticReadinessRecord";
import { startBuildJob } from "../../project/services/buildStartService";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const OPERATOR_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYnVpbGRfYWRtaW4ifQ.signature";
const mockGetBranchHead = jest.fn();
const mockPush = jest.fn();
const mockCompare = jest.fn();
const mockInvoke = jest.fn();
const mockGetSession = jest.fn();

jest.mock("../../infra/github/githubService", () => ({
  getWorkflowAdminKey: jest.fn(async () => null),
  getBranchHeadSha: (...params: unknown[]) => mockGetBranchHead(...params),
  pushFilesToRepoAdvanced: (...params: unknown[]) => mockPush(...params),
  compareLocalFilesWithRepo: (...params: unknown[]) => mockCompare(...params),
}));
jest.mock("../supabase", () => ({
  ensureSupabaseClient: jest.fn(async () => ({
    auth: { getSession: () => mockGetSession() },
    functions: { invoke: (...params: unknown[]) => mockInvoke(...params) },
  })),
}));

describe("startBuildJob integration", () => {
  const store = new Map<string, string>();
  const deps = {
    storageGetItem: async (key: string) => store.get(key) ?? null,
    storageSetItem: async (key: string, value: string) => { store.set(key, value); },
  };
  const project = makeProjectData({
    id: "project-1",
    files: [makeProjectFile("app.json", "{}"), makeProjectFile("src/index.ts", "export const x=1;")],
    linkedRepo: "owner/repo",
    linkedBranch: "main",
  });
  const files = getCanonicalProjectFilesForOps(project);
  const comparison = { remoteSha: SHA_B, isPartial: false, modified: 0, localOnly: 0, remoteOnly: 0 };

  async function recordSync(baseFiles = files) {
    await markRepoSyncSignature({
      linkedRepo: project.linkedRepo, linkedBranch: project.linkedBranch, projectId: project.id,
      files: baseFiles, remoteSha: SHA_A, storageSetItem: deps.storageSetItem,
    });
  }

  function approvals(sha: string, diagnosticSha = sha) {
    const repo = project.linkedRepo ?? "";
    const branch = project.linkedBranch ?? "";
    store.set(diagnosticReadinessRecordKeyForSelection(project), JSON.stringify(buildDiagnosticReadinessRecord({
      repo, branch,
      projectFingerprint: computeDiagnosticProjectFingerprint(files),
      sourceCommitSha: diagnosticSha,
      diagnosticOk: true,
      includePipelineChecks: true,
      focusedModes: ["preview"],
    })));
    store.set(ciLiteSnapshotKeyForSelection(project), JSON.stringify({
      repo, branch, sha, checkoutVerified: true, conclusion: "success", lintOk: true, typecheckOk: true, runAtMs: Date.now(),
    }));
  }

  beforeEach(() => {
    store.clear();
    jest.clearAllMocks();
    approvals(SHA_A);
    mockGetBranchHead.mockReset().mockResolvedValue(SHA_A);
    mockPush.mockReset().mockResolvedValue({ commitSha: SHA_B });
    mockCompare.mockReset().mockResolvedValue(comparison);
    mockGetSession.mockReset().mockResolvedValue({ data: { session: { access_token: OPERATOR_JWT } } });
    mockInvoke.mockReset().mockResolvedValue({ data: { ok: true, jobId: 42, approved_commit_sha: SHA_A, status: "queued" }, error: null });
  });

  it("dispatches the approved SHA for an unchanged repo and normalizes a numeric job ID", async () => {
    await recordSync();
    await expect(startBuildJob({ project, deps, buildProfile: "development" })).resolves.toMatchObject({
      jobId: "42", buildProfile: "development", sourceCommitSha: SHA_A, dispatchStatus: "queued",
    });
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledWith("trigger-eas-build", {
      headers: { Authorization: "Bearer " + OPERATOR_JWT, "content-type": "application/json" },
      body: {
        githubRepo: "owner/repo", branch: "main", buildProfile: "development",
        approvedCommitSha: SHA_A, requestId: expect.any(String),
      },
    });
  });

  it("pushes local changes against the recorded head, then blocks the approval for the old commit", async () => {
    await recordSync([makeProjectFile("app.json", "{\"old\":true}")]);
    mockGetBranchHead.mockResolvedValueOnce(SHA_A).mockResolvedValue(SHA_B);
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/ci_lite_sha_mismatch/);
    expect(mockPush).toHaveBeenCalledWith("owner", "repo", files, expect.objectContaining({ branch: "main", expectedHeadSha: SHA_A }));
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("blocks if a local deletion is still present remotely after an upsert push", async () => {
    await recordSync([makeProjectFile("obsolete.ts", "export {};")]);
    mockCompare.mockResolvedValue({ ...comparison, remoteOnly: 1 });
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/vollständige Dateiabgleich/);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("requires diagnostics for the same SHA as current CI", async () => {
    await recordSync();
    approvals(SHA_A, SHA_B);
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/diagnostic_not_green/);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("does not dispatch if push fails", async () => {
    await recordSync([makeProjectFile("app.json", "{\"old\":true}")]);
    mockPush.mockRejectedValue(new Error("push failed"));
    await expect(startBuildJob({ project, deps })).rejects.toThrow("push failed");
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("blocks an unknown sync baseline or a remotely changed branch", async () => {
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/Sync-Status/);
    await recordSync();
    mockGetBranchHead.mockResolvedValue(SHA_B);
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/Sync-Status/);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("rejects ambiguous canonical paths before remote operations", async () => {
    const conflicting = { ...project, files: [
      makeProjectFile("src/App.tsx", "export default 1;"), makeProjectFile("./src//App.tsx", "export default 2;"),
    ] };
    await expect(startBuildJob({ project: conflicting, deps })).rejects.toThrow(/widersprüchliche Pfade/);
    expect(mockGetBranchHead).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("requires authorized credentials before a remote operation", async () => {
    await recordSync();
    mockGetSession.mockResolvedValue({ data: { session: null } });
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/build_admin/i);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("rejects malformed job IDs and a mismatched dispatch acknowledgement", async () => {
    await recordSync();
    mockInvoke.mockResolvedValueOnce({ data: { ok: true, jobId: "invalid", approved_commit_sha: SHA_A }, error: null });
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/positive numerische ID/);
    mockInvoke.mockResolvedValueOnce({ data: { ok: true, jobId: 123, approved_commit_sha: SHA_B }, error: null });
    await expect(startBuildJob({ project, deps })).rejects.toThrow(/freigegebenen Commit/);
  });

  it("stops a pending operation when the project changes", async () => {
    await recordSync();
    await expect(startBuildJob({ project, deps, isCurrentProject: () => false })).rejects.toThrow(/Auswahl wurde inzwischen geändert/);
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
