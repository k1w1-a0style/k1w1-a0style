import {
  computeProjectFilesSignature,
  getRepoSyncState,
  markRepoSyncSignature,
} from "../lib/repoSyncOrchestration";
import { makeProjectFile } from "./helpers/projectTestHelpers";

const sha = "a".repeat(40);

describe("repoSyncOrchestration", () => {
  it("returns in_sync after marking signature for same files", async () => {
    const store = new Map<string, string>();
    const files = [makeProjectFile("app.json", "{}")];

    await markRepoSyncSignature({
      remoteSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files,
      storageSetItem: async (k, v) => void store.set(k, v),
    });

    const state = await getRepoSyncState({
      remoteHeadSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files,
      storageGetItem: async (k) => store.get(k) ?? null,
    });

    expect(state).toBe("in_sync");
  });

  it("returns out_of_sync when files changed after mark", async () => {
    const store = new Map<string, string>();
    await markRepoSyncSignature({
      remoteSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [makeProjectFile("a.ts", "export const a = 1;")],
      storageSetItem: async (k, v) => void store.set(k, v),
    });

    const state = await getRepoSyncState({
      remoteHeadSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [makeProjectFile("a.ts", "export const a = 2;")],
      storageGetItem: async (k) => store.get(k) ?? null,
    });

    expect(state).toBe("out_of_sync");
  });

  it("reports changes on each side against a commit-scoped project baseline", async () => {
    const store = new Map<string, string>();
    const files = [makeProjectFile("App.tsx", "one")];
    const selection = { projectId: "one", linkedRepo: "owner/repo", linkedBranch: "topic" };
    await markRepoSyncSignature({
      ...selection, files, remoteSha: sha,
      storageSetItem: async (key, value) => void store.set(key, value),
    });
    const check = {
      ...selection, files, remoteHeadSha: "b".repeat(40),
      storageGetItem: async (key: string) => store.get(key) ?? null,
    };
    await expect(getRepoSyncState(check)).resolves.toBe("remote_changed");
    await expect(getRepoSyncState({ ...check, files: [makeProjectFile("App.tsx", "two")] })).resolves.toBe("both_changed");
    await expect(getRepoSyncState({ ...check, projectId: "another" })).resolves.toBe("unknown");
    await expect(getRepoSyncState({ ...check, remoteHeadSha: undefined })).resolves.toBe("unknown");

    await markRepoSyncSignature({
      ...selection, files, remoteSha: check.remoteHeadSha, partial: true,
      storageSetItem: async (key, value) => void store.set(key, value),
    });
    await expect(getRepoSyncState(check)).resolves.toBe("partial");
  });

  it("signature is deterministic regardless of file order", () => {
    const a = computeProjectFilesSignature([
      makeProjectFile("b.ts", "2"),
      makeProjectFile("a.ts", "1"),
    ]);
    const b = computeProjectFilesSignature([
      makeProjectFile("a.ts", "1"),
      makeProjectFile("b.ts", "2"),
    ]);

    expect(a).toBe(b);
  });

  it("treats path variants as the same canonical file path", async () => {
    const store = new Map<string, string>();
    await markRepoSyncSignature({
      remoteSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [makeProjectFile("./src//App.tsx", "export default 1;")],
      storageSetItem: async (k, v) => void store.set(k, v),
    });

    const state = await getRepoSyncState({
      remoteHeadSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [makeProjectFile("src/App.tsx", "export default 1;")],
      storageGetItem: async (k) => store.get(k) ?? null,
    });

    expect(state).toBe("in_sync");
  });

  it("reports conflict for duplicate canonical paths", async () => {
    const store = new Map<string, string>();
    await markRepoSyncSignature({
      remoteSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [
        makeProjectFile("src/App.tsx", "a"),
        makeProjectFile("./src//App.tsx", "b"),
      ],
      storageSetItem: async (k, v) => void store.set(k, v),
    });

    const state = await getRepoSyncState({
      remoteHeadSha: sha,
      projectId: "project-one",
      linkedRepo: "owner/repo",
      linkedBranch: "main",
      files: [
        makeProjectFile("src/App.tsx", "a"),
        makeProjectFile("./src//App.tsx", "b"),
      ],
      storageGetItem: async (k) => store.get(k) ?? null,
    });

    expect(state).toBe("conflict");
  });

  it("produces deterministic fail-closed signature for canonical conflicts (order independent)", () => {
    const a = computeProjectFilesSignature([
      makeProjectFile("src/App.tsx", "a"),
      makeProjectFile("./src//App.tsx", "b"),
    ]);
    const b = computeProjectFilesSignature([
      makeProjectFile("./src//App.tsx", "b"),
      makeProjectFile("src/App.tsx", "a"),
    ]);

    expect(a).toBe(b);
  });

  it("changes signature when only one conflicting duplicate variant changes", () => {
    const before = computeProjectFilesSignature([
      makeProjectFile("src/App.tsx", "a"),
      makeProjectFile("./src//App.tsx", "b"),
    ]);
    const after = computeProjectFilesSignature([
      makeProjectFile("src/App.tsx", "a"),
      makeProjectFile("./src//App.tsx", "c"),
    ]);

    expect(before).not.toBe(after);
  });
});
