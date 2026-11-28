import { applyPreflightPatch } from "../lib/diagnostics/patchEngine";
import type { ProjectFile } from "../shared/types/project";
import type { PreflightPatch } from "../lib/diagnostics/preflightTypes";

describe("patch engine transaction", () => {
  it("applies nonconflicting operations together", async () => {
    const files: ProjectFile[] = [
      { path: "foo.txt", content: "old" },
      { path: "bar.json", content: JSON.stringify({ keep: true }) },
    ];

    const patch: PreflightPatch = {
      delete: ["foo.txt"],
      upsert: [{ path: "baz.txt", content: "new" }],
      jsonMerge: [{ path: "bar.json", patch: { a: 1 }, createIfMissing: false }],
    };

    const next = await applyPreflightPatch(files, patch);

    const m = new Map(next.map((f) => [f.path, f.content] as const));
    expect(m.has("foo.txt")).toBe(false);
    expect(m.get("baz.txt")).toBe("new");
    expect(JSON.parse(m.get("bar.json") as string)).toEqual({ keep: true, a: 1 });
  });
  it("rejects delete and upsert of the same normalized target", async () => {
    await expect(applyPreflightPatch([], {
      delete: ["src/a.txt"],
      upsert: [{ path: "src//a.txt", content: "new" }],
    })).rejects.toThrow(/Widersprüchliche Patch-Operationen/);
  });
});
