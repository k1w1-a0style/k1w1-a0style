import { runTriggerBuildFlow, type TriggerBuildFlowDeps } from "../supabase/functions/trigger-eas-build/flow";

const SHA = "a".repeat(40);
const input = {
  githubRepo: "owner/repo",
  buildProfile: "preview" as const,
  branch: "feature/x",
  approvedCommitSha: SHA,
  requestId: "45b3ec4b-5c87-462d-9168-24098eb0a96a",
};

function dependencies(overrides: Partial<TriggerBuildFlowDeps> = {}) {
  return {
    resolveCommitSha: async () => SHA,
    reserveBuildJob: jest.fn(async () => ({ id: 123, created: true, status: "dispatching" })),
    dispatchBuild: jest.fn(async () => ({ ok: true, status: 204, bodyText: "" })),
    finishDispatch: jest.fn(async () => undefined),
    ...overrides,
  };
}

describe("trigger-eas-build dispatch lifecycle", () => {
  it.each([null, "b".repeat(40)])("blocks before inserting a job when verified branch head is %s", async (head) => {
    const deps = dependencies({ resolveCommitSha: async () => head });
    await expect(runTriggerBuildFlow(input, deps)).resolves.toMatchObject({ ok: false, status: head ? 409 : 502 });
    expect(deps.reserveBuildJob).not.toHaveBeenCalled();
    expect(deps.dispatchBuild).not.toHaveBeenCalled();
  });

  it("dispatches only the approved SHA and marks queued after acknowledgement", async () => {
    const deps = dependencies();
    await expect(runTriggerBuildFlow(input, deps)).resolves.toEqual({ ok: true, jobId: 123, status: "queued" });
    expect(deps.dispatchBuild).toHaveBeenCalledWith({
      githubRepo: input.githubRepo,
      payload: expect.objectContaining({
        client_payload: expect.objectContaining({ job_id: 123, ref: SHA, source_commit_sha: SHA }),
      }),
    });
    expect(deps.finishDispatch).toHaveBeenCalledWith(123, expect.objectContaining({ status: "queued" }));
  });

  it("records a definite dispatch rejection outside the active states", async () => {
    const deps = dependencies({ dispatchBuild: async () => ({ ok: false, status: 403, bodyText: "denied" }) });
    await expect(runTriggerBuildFlow(input, deps)).resolves.toMatchObject({ ok: false, status: 502 });
    expect(deps.finishDispatch).toHaveBeenCalledWith(123, expect.objectContaining({ status: "error" }));
  });

  it("keeps an uncertain dispatch eligible for reconciliation without repeating it", async () => {
    const deps = dependencies({
      reserveBuildJob: jest.fn()
        .mockResolvedValueOnce({ id: 123, created: true, status: "dispatching" })
        .mockResolvedValueOnce({ id: 123, created: false, status: "dispatch_unknown" }),
      dispatchBuild: jest.fn().mockRejectedValue(new Error("transport timeout")),
    });
    await expect(runTriggerBuildFlow(input, deps)).resolves.toEqual({ ok: true, jobId: 123, status: "dispatch_unknown" });
    expect(deps.finishDispatch).toHaveBeenCalledWith(123, expect.objectContaining({ status: "dispatch_unknown" }));
    await expect(runTriggerBuildFlow(input, deps)).resolves.toMatchObject({ jobId: 123, status: "dispatch_unknown" });
    expect(deps.dispatchBuild).toHaveBeenCalledTimes(1);
  });

  it("returns the reserved ID for reconciliation when acknowledgement writeback fails", async () => {
    const deps = dependencies({ finishDispatch: jest.fn().mockRejectedValue(new Error("DB write failure")) });
    await expect(runTriggerBuildFlow(input, deps)).resolves.toEqual({ ok: true, jobId: 123, status: "dispatch_unknown" });
  });
});
