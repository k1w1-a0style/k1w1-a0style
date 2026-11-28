import { makeProjectData } from "./helpers/projectTestHelpers";
import { getCanonicalProjectFilesForOps } from "../lib/getMaterializedProjectFiles";

const SHA = "a".repeat(40);
const mockGetItem = jest.fn();
const mockAssertBuildReadiness = jest.fn();
const mockInvoke = jest.fn();
const mockGetRepoSyncState = jest.fn();

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: mockGetItem,
}));

jest.doMock(require.resolve("../lib/buildReadiness"), () => {
  const actual = jest.requireActual("../lib/buildReadiness");
  return {
    ...actual,
    assertBuildReadiness: mockAssertBuildReadiness,
  };
});

jest.doMock(require.resolve("../infra/github/githubService"), () => ({
  getWorkflowAdminKey: jest.fn(async () => "adminkey"),
  getBranchHeadSha: jest.fn(async () => SHA),
  pushFilesToRepoAdvanced: jest.fn(),
}));

jest.doMock(require.resolve("../lib/diagnostics/ciAutoFix"), () => ({
  autoFixCIWorkflows: jest.fn(),
}));

jest.doMock(require.resolve("../lib/repoSyncOrchestration"), () => {
  const actual = jest.requireActual("../lib/repoSyncOrchestration");
  return {
    ...actual,
    getRepoSyncState: mockGetRepoSyncState,
    markRepoSyncSignature: jest.fn(),
  };
});

jest.doMock(require.resolve("../lib/supabase"), () => ({
  ensureSupabaseClient: jest.fn(async () => ({
    auth: {
      getSession: jest.fn(async () => ({
        data: { session: { access_token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYnVpbGRfYWRtaW4ifQ.signature" } },
      })),
    },
    functions: { invoke: mockInvoke },
  })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { startBuildJob } = require("../project/services/buildStartService");

function makeProject(overrides = {}) {
  return makeProjectData({
    linkedRepo: "owner/repo",
    linkedBranch: "main",
    ...overrides,
  });
}

describe("startBuildJob readiness contract integration", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAssertBuildReadiness.mockRejectedValue(
      new Error("ci_lite_sha_mismatch: Repo/Branch wurden seit dem letzten CI-Lite-Run geaendert (SHA-Mismatch)"),
    );
    mockGetRepoSyncState.mockResolvedValue("in_sync");
    mockInvoke.mockResolvedValue({ data: { jobId: 42, approved_commit_sha: SHA }, error: null });
  });

  it("delegates build gating to the centralized readiness contract for the selected sync head before dispatch", async () => {
    const project = makeProject();

    await expect(startBuildJob({ project, buildProfile: "preview" })).rejects.toThrow(
      /ci_lite_sha_mismatch/i,
    );

    expect(mockAssertBuildReadiness).toHaveBeenCalledWith(
      project,
      {},
      expect.objectContaining({
        projectFiles: expect.any(Array),
        expectedCommitSha: SHA,
      }),
    );
    expect(mockGetRepoSyncState).toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("continues with sync and dispatch after the centralized readiness contract resolves", async () => {
    mockAssertBuildReadiness.mockResolvedValue({ snapshot: { sha: SHA } });
    const project = makeProject({ linkedRepo: " owner/repo ", linkedBranch: "main" });
    const canonicalFiles = getCanonicalProjectFilesForOps(project);

    await expect(startBuildJob({ project, buildProfile: "preview" })).resolves.toMatchObject({
      githubRepo: "owner/repo",
      branch: "main",
      buildProfile: "preview",
      jobId: "42",
    });

    expect(mockAssertBuildReadiness).toHaveBeenCalledWith(
      project,
      {},
      expect.objectContaining({
        projectFiles: expect.any(Array),
        expectedCommitSha: SHA,
      }),
    );
    expect(mockGetRepoSyncState).toHaveBeenCalledWith({
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      projectId: project.id,
      remoteHeadSha: SHA,
      files: canonicalFiles,
      storageGetItem: undefined,
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    "owner",
    "owner/",
    "/repo",
    "owner/repo/extra",
    "owner /repo",
    "owner/ repo",
    "owner/repo?",
  ])("rejects invalid linkedRepo early before readiness checks (%s)", async (linkedRepo) => {
    mockAssertBuildReadiness.mockResolvedValue({ snapshot: { sha: SHA } });
    const project = makeProject({ linkedRepo, linkedBranch: "main" });

    await expect(startBuildJob({ project, buildProfile: "preview" })).rejects.toThrow(
      /GitHub-Repo ist ungueltig/i,
    );

    expect(mockAssertBuildReadiness).not.toHaveBeenCalled();
    expect(mockGetRepoSyncState).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
