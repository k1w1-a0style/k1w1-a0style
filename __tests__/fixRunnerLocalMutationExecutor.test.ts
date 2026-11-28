import type { ProjectData } from "../shared/types/project";
import { makePreflightPatch } from "./helpers/preflightTestHelpers";
import {
  applyPatchLocally,
  undoHistoryEntries,
} from "../screens/DiagnosticScreen/hooks/fixRunnerLocalMutationExecutor";

function makeProjectRef(files: Array<{ path: string; content: string }>) {
  return {
    current: {
      id: "p1",
      name: "demo",
      files,
    } as ProjectData,
  };
}

describe("fixRunnerLocalMutationExecutor", () => {
  test("applyPatchLocally blocks empty patches", async () => {
    const projectRef = makeProjectRef([{ path: "app.json", content: "{}" }]);

    await expect(
      applyPatchLocally({
        label: "empty",
        patch: makePreflightPatch(),
        projectRef,
        replaceProjectFiles: jest.fn(async () => undefined),
      }),
    ).rejects.toMatchObject({ status: "blocked" });
  });

  test("undoHistoryEntries returns undone count and fail message", async () => {
    const replaceProjectFiles = jest.fn(async () => {
      throw new Error("kaputt");
    });

    const result = await undoHistoryEntries({
      entries: [
        {
          label: "x",
          at: Date.now(),
          projectId: "p1",
          changes: [{ path: "app.json", previous: "{}", applied: "new" }],
        },
      ],
      projectId: "p1",
      currentFiles: [{ path: "app.json", content: "new" }],
      replaceProjectFiles,
    });

    expect(result.undone).toBe(0);
    expect(result.failedMessage).toBe("kaputt");
  });

  test("applyPatchLocally rejects contradictory delete and upsert", async () => {
    const projectRef = makeProjectRef([
      { path: "app.json", content: '{"expo":{"name":"old"}}' },
    ]);
    const replaceProjectFiles = jest.fn(async () => undefined);
    await expect(applyPatchLocally({
        label: "atomic",
        patch: makePreflightPatch({
          delete: ["app.json"],
          upsert: [{ path: "app.json", content: '{"expo":{"name":"new"}}' }],
        }),
        projectRef,
        replaceProjectFiles,
    })).rejects.toThrow(/Widersprüchliche Patch-Operationen/);

    expect(replaceProjectFiles).not.toHaveBeenCalled();
  });

  test("applyPatchLocally reports failed without partial mutation when atomic commit fails", async () => {
    const projectRef = makeProjectRef([{ path: "app.json", content: "{}" }]);
    await expect(
      applyPatchLocally({
        label: "atomic-fail",
        patch: makePreflightPatch({ delete: ["app.json"] }),
        projectRef,
        replaceProjectFiles: jest.fn(async () => {
          throw new Error("Speichern fehlgeschlagen");
        }),
      }),
    ).rejects.toMatchObject({
      status: "failed",
      localChangeApplied: false,
      partial: false,
    });
  });
});

test("undo all does not commit even one reversal if a later undo conflicts", async () => {
  const replaceProjectFiles = jest.fn();
  const currentFiles = [
    { path: "app.json", content: "newest editor change" },
    { path: "eas.json", content: "latest fix" },
  ];
  const result = await undoHistoryEntries({
    entries: [
      {
        label: "latest",
        at: 2,
        projectId: "p1",
        changes: [{ path: "eas.json", previous: "before", applied: "latest fix" }],
      },
      {
        label: "older",
        at: 1,
        projectId: "p1",
        changes: [{ path: "app.json", previous: "before", applied: "older fix" }],
      },
    ],
    projectId: "p1",
    currentFiles,
    replaceProjectFiles,
  });

  expect(result).toEqual({ undone: 0, nextFiles: currentFiles, failedMessage: expect.stringMatching(/Dateikonflikt/) });
  expect(replaceProjectFiles).not.toHaveBeenCalled();
});
