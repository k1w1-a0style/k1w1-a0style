import { dispatchWorkflowFix, syncPatchToGitHub } from "../screens/DiagnosticScreen/hooks/fixRunnerGitHubAdapter";
import { makePreflightPatch, makeProjectRef } from "./helpers/preflightTestHelpers";

const mockCommitSha = "a".repeat(40);
jest.mock("../infra/github/githubService", () => ({
  applyRepoFilePatchAtomic: jest.fn(async () => ({ commitSha: mockCommitSha })),
  getBranchHeadSha: jest.fn(async () => mockCommitSha),
  compareLocalFilesWithRepo: jest.fn(async () => ({
    remoteSha: mockCommitSha, isPartial: false, modified: 0, localOnly: 0, remoteOnly: 0,
  })),
  triggerWorkflow: jest.fn(async () => undefined),
}));

jest.mock("../lib/repoSyncOrchestration", () => ({
  markRepoSyncSignature: jest.fn(async () => undefined),
}));

const {
  applyRepoFilePatchAtomic,
  triggerWorkflow,
} = jest.requireMock("../infra/github/githubService") as {
  applyRepoFilePatchAtomic: jest.Mock;
  triggerWorkflow: jest.Mock;
};

const { markRepoSyncSignature } = jest.requireMock("../lib/repoSyncOrchestration") as {
  markRepoSyncSignature: jest.Mock;
};

describe("fixRunnerGitHubAdapter", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("syncPatchToGitHub syncs a pinned snapshot atomically and marks signature", async () => {
    const projectRef = makeProjectRef({
      id: "p1",
      name: "demo",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [{ path: "app.json", content: '{"expo":{"name":"Demo"}}' }],
    });

    await syncPatchToGitHub({
      label: "Sync",
      patch: makePreflightPatch({
        upsert: [{ path: "app.json", content: "{}" }],
        delete: ["package.json"],
      }),
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      projectRef,
    });

    expect(applyRepoFilePatchAtomic).toHaveBeenCalledWith(
      "owner",
      "repo",
      expect.objectContaining({
        upsert: expect.arrayContaining([
          expect.objectContaining({
            path: "app.json",
          }),
        ]),
        delete: ["package.json"],
      }),
      expect.objectContaining({ branch: "main", message: "Diagnostics: Sync", expectedHeadSha: mockCommitSha }),
    );
    const callPayload = applyRepoFilePatchAtomic.mock.calls[0]?.[2] as {
      upsert?: Array<{ path: string; content: string }>;
    };
    const appJsonEntry = callPayload.upsert?.find((entry) => entry.path === "app.json");
    expect(String(appJsonEntry?.content ?? "")).toMatch(/"expo"/);
    expect(markRepoSyncSignature).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "p1", remoteSha: mockCommitSha, partial: false,
    }));
  });

  test("dispatchWorkflowFix surfaces truthful missing_workflow error on 404", async () => {
    triggerWorkflow
      .mockRejectedValueOnce(new Error("404 not found"));

    const applyPatch = jest.fn(async () => undefined);

    await expect(dispatchWorkflowFix({
      owner: "owner",
      repo: "repo",
      workflowFileName: "wf.yml",
      workflowRef: "main",
      inputs: {},
      fallbackPatch: makePreflightPatch({ upsert: [{ path: "wf.yml", content: "x" }] }),
      applyPatch,
    })).rejects.toThrow(/missing_workflow/i);

    expect(applyPatch).not.toHaveBeenCalled();
    expect(triggerWorkflow).toHaveBeenCalledTimes(1);
  });

  test("syncPatchToGitHub fails honestly when local project drifts during sync", async () => {
    const projectRef = makeProjectRef({
      id: "p1",
      name: "demo",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [{ path: "app.json", content: '{"expo":{"name":"Demo"}}' }],
    });
    applyRepoFilePatchAtomic.mockImplementationOnce(async () => {
      projectRef.current = {
        ...projectRef.current!,
        files: [{ path: "app.json", content: "{\"changed\":true}" }],
      };
    });

    await expect(syncPatchToGitHub({
      label: "Sync",
      patch: makePreflightPatch({
        upsert: [{ path: "app.json", content: "{}" }],
      }),
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      projectRef,
    })).rejects.toThrow(/seit der Diagnose geändert/i);

    expect(markRepoSyncSignature).not.toHaveBeenCalled();
  });
});
