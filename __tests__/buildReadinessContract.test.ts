import { CI_LITE_PERSISTENCE_REASONS, CI_LITE_WORKFLOW_ID } from "../lib/ciLitePersistence";
import { computeDiagnosticProjectFingerprint } from "../lib/diagnosticReadinessRecord";
import { evaluateBuildReadiness } from "../lib/buildReadiness";
import { ciLiteSnapshotKeyForSelection } from "../lib/storageKeys";
import { makeProjectData } from "./helpers/projectTestHelpers";

const NOW = 1_710_000_000_000;
const SHA = "a".repeat(40);

function makeProject(overrides = {}) {
  return makeProjectData({
    linkedRepo: "owner/repo",
    linkedBranch: "main",
    ...overrides,
  });
}

function buildScopedGreenStorageMap(params: {
  repo?: string;
  branch?: string;
  snapshotOverrides?: Record<string, unknown>;
  diagnosticValue?: string;
  diagnosticFingerprintFiles?: ReturnType<typeof makeProject>["files"];
} = {}): Record<string, string | null> {
  const repo = params.repo ?? "owner/repo";
  const branch = params.branch ?? "main";
  return {
    [`diagnostic_readiness_record::${encodeURIComponent(repo)}::${encodeURIComponent(branch)}`]: JSON.stringify({
      version: 2,
      repo,
      branch,
      projectFingerprint: computeDiagnosticProjectFingerprint(params.diagnosticFingerprintFiles ?? makeProject().files),
      sourceCommitSha: SHA,
      diagnosticOk: params.diagnosticValue !== "false",
      includePipelineChecks: true,
      focusedModes: ["preview"],
      checkedAt: new Date(NOW).toISOString(),
    }),
    [`diagnostic_last_ok::${encodeURIComponent(repo)}::${encodeURIComponent(branch)}`]:
      params.diagnosticValue ?? "true",
    [ciLiteSnapshotKeyForSelection({ linkedRepo: repo, linkedBranch: branch })]: JSON.stringify({
      repo,
      branch,
      sha: SHA,
      checkoutVerified: true,
      runAtMs: NOW,
      workflowId: CI_LITE_WORKFLOW_ID,
      jobId: "job-123",
      runId: 321,
      conclusion: "success",
      lintOk: true,
      typecheckOk: true,
      ...(params.snapshotOverrides ?? {}),
    }),
  };
}

describe("evaluateBuildReadiness", () => {
  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns a structured ok result when diagnostics and CI-Lite gates are green", async () => {
    const storageMap = buildScopedGreenStorageMap();

    const result = await evaluateBuildReadiness(makeProject(), {
      storageGetItem: async (key: string) => storageMap[key] ?? null,
      getBranchHeadSha: async () => SHA,
    });

    expect(result).toMatchObject({
      ok: true,
      reasonCode: null,
      message: null,
      context: {
        linkedRepo: "owner/repo",
        linkedBranch: "main",
        diagnosticOk: true,
      },
      snapshot: {
        repo: "owner/repo",
        branch: "main",
        sha: SHA,
        conclusion: "success",
      },
    });
  });

  it("returns invalid_repo for malformed repo selections", async () => {
    const result = await evaluateBuildReadiness(makeProject({ linkedRepo: "broken-repo" }), {
      storageGetItem: async () => null,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      reasonCode: "invalid_repo",
      message:
        'Kein gueltiges Ziel-Repo verknuepft. Bitte in "Connections" ein Repo auswaehlen.',
    });
  });

  it("returns missing_branch when no linked branch is selected", async () => {
    const result = await evaluateBuildReadiness(makeProject({ linkedBranch: "" }), {
      storageGetItem: async () => null,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      reasonCode: "missing_branch",
      message: "Branch fehlt (im Repo-Screen auswaehlen)",
    });
  });

  it("returns diagnostic_not_green when the diagnostic gate is not verified", async () => {
    const storageMap = buildScopedGreenStorageMap({ diagnosticValue: "false" });

    const result = await evaluateBuildReadiness(makeProject(), {
      storageGetItem: async (key: string) => storageMap[key] ?? null,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      reasonCode: "diagnostic_not_green",
      message: "Diagnostik nicht gruen – im Diagnostic-Screen ausfuehren",
    });
  });

  it("returns diagnostic_not_green when diagnostics are green but bound to an outdated project fingerprint", async () => {
    const storageMap = buildScopedGreenStorageMap();
    storageMap["diagnostic_readiness_record::owner%2Frepo::main"] = JSON.stringify({
      version: 2,
      repo: "owner/repo",
      branch: "main",
      projectFingerprint: "stale-fingerprint",
      diagnosticOk: true,
      includePipelineChecks: true,
      focusedModes: ["preview"],
      checkedAt: new Date(NOW).toISOString(),
    });

    const result = await evaluateBuildReadiness(makeProject(), {
      storageGetItem: async (key: string) => storageMap[key] ?? null,
      getBranchHeadSha: async () => SHA,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      reasonCode: "diagnostic_not_green",
      message: "Diagnostik nicht gruen – im Diagnostic-Screen ausfuehren",
    });
  });

  it("uses explicit canonical project files for diagnostic fingerprint checks when provided", async () => {
    const canonicalFiles = [{ path: "app.json", content: "{\"expo\":{}}" }];
    const storageMap = buildScopedGreenStorageMap({
      diagnosticFingerprintFiles: canonicalFiles,
    });

    const result = await evaluateBuildReadiness(
      makeProject({
        files: [],
      }),
      {
        storageGetItem: async (key: string) => storageMap[key] ?? null,
        getBranchHeadSha: async () => SHA,
      },
      {
        projectFiles: canonicalFiles,
      },
    );

    expect(result).toMatchObject({
      ok: true,
      reasonCode: null,
      context: {
        linkedRepo: "owner/repo",
        linkedBranch: "main",
        diagnosticOk: true,
      },
      snapshot: {
        repo: "owner/repo",
        branch: "main",
        sha: SHA,
      },
    });
  });

  it("returns canonical build message for invalid CI-Lite snapshots instead of persistence parser details", async () => {
    const storageMap = buildScopedGreenStorageMap({
      snapshotOverrides: { workflowId: "other-workflow.yml" },
    });

    const result = await evaluateBuildReadiness(makeProject(), {
      storageGetItem: async (key: string) => storageMap[key] ?? null,
      getBranchHeadSha: async () => SHA,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      reasonCode: "ci_lite_invalid_snapshot",
      message: "CI-Lite-Snapshot ist ungueltig oder passt nicht zur Persistenz",
    });
    expect(result.message).not.toBe(CI_LITE_PERSISTENCE_REASONS.WORKFLOW_MISMATCH);
  });

  it.each([
    {
      label: "ci_lite_stale when the persisted CI-Lite snapshot is too old",
      storageMap: buildScopedGreenStorageMap({
        snapshotOverrides: { runAtMs: NOW - 7 * 60 * 60 * 1000 },
      }),
      headSha: SHA,
      expected: {
        reasonCode: "ci_lite_stale",
        message: "CI-Lite ist veraltet",
      },
    },
    {
      label: "ci_lite_sha_mismatch when the branch head changed after the last CI-Lite run",
      storageMap: buildScopedGreenStorageMap(),
      headSha: "b".repeat(40),
      expected: {
        reasonCode: "ci_lite_sha_mismatch",
        message: "Repo/Branch wurden seit dem letzten CI-Lite-Run geaendert (SHA-Mismatch)",
      },
    },
  ])("returns $label", async ({ storageMap, headSha, expected }) => {
    const result = await evaluateBuildReadiness(makeProject(), {
      storageGetItem: async (key: string) => storageMap[key] ?? null,
      getBranchHeadSha: async () => headSha,
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject(expected);
  });
});
