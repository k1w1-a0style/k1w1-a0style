import {
  applyUndoHistoryEntry,
  buildPatchApplyState,
  collectNormalizedTouchedPaths,
  countPatchOperations,
} from "../screens/DiagnosticScreen/hooks/fixRunnerMutationHelpers";
import { makePreflightPatch } from "./helpers/preflightTestHelpers";
import type { FixHistoryEntry } from "../screens/DiagnosticScreen/types";

describe("fixRunnerMutationHelpers", () => {
  test("countPatchOperations sums upsert/delete/jsonMerge lengths", () => {
    const patch = makePreflightPatch({
      upsert: [{ path: "a.txt", content: "1" }],
      delete: ["b.txt"],
      jsonMerge: [{ path: "c.json", patch: {}, createIfMissing: true }],
    });
    expect(countPatchOperations(patch)).toBe(3);
  });

  test("collectNormalizedTouchedPaths returns sorted normalized paths", () => {
    const patch = makePreflightPatch({
      upsert: [{ path: "src/z.ts", content: "export {};" }],
      delete: ["src/a.ts"],
    });
    expect(collectNormalizedTouchedPaths(patch)).toEqual(["src/a.ts", "src/z.ts"]);
  });

  test("buildPatchApplyState produces next files and delete paths", async () => {
    const patch = makePreflightPatch({
      upsert: [{ path: "index.ts", content: "export const b = 1;" }],
      delete: ["index.js"],
    });
    const state = await buildPatchApplyState({
      patch,
      currentFiles: [
        { path: "index.js", content: "old" },
        { path: "index.ts", content: "old-b" },
      ],
    });
    expect(state.changes).toEqual([
      { path: "index.js", previous: "old", applied: undefined },
      { path: "index.ts", previous: "old-b", applied: "export const b = 1;" },
    ]);
    expect(state.nextFiles).toEqual([{ path: "index.ts", content: "export const b = 1;" }]);
  });

  test("applyUndoHistoryEntry replays created deletions and snapshot restore", async () => {
    const replaceProjectFiles = jest.fn(async () => undefined);
    const entry: FixHistoryEntry = {
      label: "x",
      at: 1,
      projectId: "p1",
      changes: [
        { path: "new.txt", previous: undefined, applied: "created" },
        { path: "a.txt", previous: "old", applied: "new" },
      ],
    };
    const nextFiles = await applyUndoHistoryEntry({
      entry,
      projectId: "p1",
      currentFiles: [
        { path: "a.txt", content: "new" },
        { path: "new.txt", content: "created" },
      ],
      replaceProjectFiles,
    });
    expect(nextFiles).toEqual([{ path: "a.txt", content: "old" }]);
    expect(replaceProjectFiles).toHaveBeenCalledWith(nextFiles, expect.any(Function));
  });
  test("refuses undo if a touched file was edited afterwards", async () => {
    const replaceProjectFiles = jest.fn();
    await expect(applyUndoHistoryEntry({
      entry: { label: "fix", at: 1, projectId: "p1", changes: [
        { path: "app.json", previous: "old", applied: "fixed" },
      ] },
      projectId: "p1",
      currentFiles: [{ path: "app.json", content: "editor" }],
      replaceProjectFiles,
    })).rejects.toThrow(/Dateikonflikt/);
    expect(replaceProjectFiles).not.toHaveBeenCalled();
  });
});
