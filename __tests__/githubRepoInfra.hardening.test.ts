import { act, renderHook } from "@testing-library/react-native";

import { pushFilesToRepoAdvanced } from "../infra/github/files";
import { getBranches } from "../infra/github/branchOps";
import { normalizeRepoPath } from "../infra/github/utils";
import { MAX_PULL_TEXT_FILES, useGitHubRepos } from "../hooks/useGitHubRepos";
import { fetchWithBackoff } from "../lib/retryWithBackoff";

jest.mock("../infra/github/tokenStore", () => ({
  getGitHubToken: jest.fn(async () => "ghp_test_token"),
}));

jest.mock("../infra/github/repos", () => ({
  getDefaultBranch: jest.fn(async () => "main"),
}));

jest.mock("../infra/github/rateLimit", () => ({
  githubLimiter: {
    checkLimit: jest.fn(async () => undefined),
  },
}));

jest.mock("../lib/retryWithBackoff", () => ({
  fetchWithBackoff: jest.fn(),
}));

jest.mock("../infra/github/githubService", () => ({
  getBranches: jest.fn(async () => []),
  getAllWorkflowRuns: jest.fn(async () => []),
  getDefaultBranch: jest.fn(async () => "main"),
}));

type MockResponseInit = {
  ok: boolean;
  status?: number;
  json?: unknown;
  text?: string;
};

const createResponse = ({ ok, status = 200, json, text = "" }: MockResponseInit): Response =>
  ({
    ok,
    status,
    json: async () => json,
    text: async () => text,
  }) as Response;

const commitSha = "a".repeat(40);
const treeSha = "b".repeat(40);
const blobSha = "c".repeat(40);
const branchResponse = createResponse({
  ok: true,
  json: { commit: { sha: commitSha, commit: { tree: { sha: treeSha } } } },
});
const treeResponse = (tree: object[], truncated = false) =>
  createResponse({ ok: true, json: { sha: treeSha, tree, truncated } });

describe("GitHub repo infra hardening", () => {
  const fetchWithBackoffMock = fetchWithBackoff as jest.MockedFunction<typeof fetchWithBackoff>;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>;
  });

  it("blocks traversal segments in normalizeRepoPath while preserving normal repo paths", () => {
    expect(normalizeRepoPath("./src\\App.tsx")).toBe("src/App.tsx");
    expect(normalizeRepoPath("docs/readme.md")).toBe("docs/readme.md");
    expect(normalizeRepoPath("../secret.txt")).toBe("");
    expect(normalizeRepoPath("src/../secret.txt")).toBe("");
    expect(normalizeRepoPath("/src/App.tsx")).toBe("");
    expect(normalizeRepoPath("src//App.tsx")).toBe("");
  });

  it("rejects traversal-like push paths before any GitHub write happens", async () => {
    await expect(
      pushFilesToRepoAdvanced("owner", "repo", [{ path: "../secret.txt", content: "x" }]),
    ).rejects.toThrow("Ungültiger Repo-Pfad: ../secret.txt");

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("keeps normal push normalization and unmanaged-workflow guard behavior", async () => {
    (global.fetch as jest.MockedFunction<typeof fetch>)
      .mockResolvedValueOnce(createResponse({ ok: true, json: { commit: { sha: "base-commit" } } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { tree: { sha: "base-tree" } } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: {
        truncated: false,
        tree: [{ path: "src/App.tsx", mode: "100755", type: "blob", sha: "old-blob" }],
      } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { sha: "blob-sha-app" } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { sha: "new-tree" } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { sha: "new-commit" } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { object: { sha: "new-commit" } } }));

    await pushFilesToRepoAdvanced("owner", "repo", [
      { path: "./src\\App.tsx", content: "export default 1;" },
      { path: ".github/workflows/custom.yml", content: "name: custom" },
    ], { branch: "main" });

    expect(global.fetch).toHaveBeenCalledTimes(7);

    const blobCall = (global.fetch as jest.Mock).mock.calls[3];
    const blobBody = JSON.parse(String((blobCall?.[1] as RequestInit | undefined)?.body ?? "{}"));
    expect(blobBody).toEqual({
      content: "ZXhwb3J0IGRlZmF1bHQgMTs=",
      encoding: "base64",
    });

    const treeCall = (global.fetch as jest.Mock).mock.calls[4];
    const treeBody = JSON.parse(String((treeCall?.[1] as RequestInit | undefined)?.body ?? "{}"));

    expect(treeBody.tree).toEqual([
      {
        path: "src/App.tsx",
        mode: "100755",
        type: "blob",
        sha: "blob-sha-app",
      },
    ]);
  });

  it("requires an explicit branch before making a push request", async () => {
    await expect(pushFilesToRepoAdvanced("owner", "repo", [{ path: "App.tsx", content: "x" }]))
      .rejects.toThrow(/Explicit branch/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects a changed remote base before creating any Git objects", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(createResponse({ ok: true, json: { commit: { sha: commitSha } } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { tree: { sha: treeSha } } }));
    await expect(pushFilesToRepoAdvanced("owner", "repo", [{ path: "App.tsx", content: "x" }], {
      branch: "main", expectedHeadSha: "f".repeat(40),
    })).rejects.toThrow(/seit der Auswahl geändert/);
    expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it("rejects a truncated base tree before updating any Git objects", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(createResponse({ ok: true, json: { commit: { sha: commitSha } } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { tree: { sha: treeSha } } }))
      .mockResolvedValueOnce(treeResponse([], true));
    await expect(pushFilesToRepoAdvanced("owner", "repo", [{ path: "App.tsx", content: "x" }], {
      branch: "main",
    })).rejects.toThrow(/unvollständig/);
    expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it("rejects a tree response for a different object before writing", async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(createResponse({ ok: true, json: { commit: { sha: commitSha } } }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { tree: { sha: treeSha } } }))
      .mockResolvedValueOnce(createResponse({
        ok: true, json: { sha: "d".repeat(40), tree: [], truncated: false },
      }));
    await expect(pushFilesToRepoAdvanced("owner", "repo", [{ path: "App.tsx", content: "x" }], {
      branch: "main",
    })).rejects.toThrow(/unvollständig oder ungültig/);
    expect((global.fetch as jest.Mock).mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it("loads the next branch page instead of hiding later branches", async () => {
    const records = Array.from({ length: 100 }, (_, index) => ({
      name: `branch-${index}`, commit: { sha: commitSha }, protected: false,
    }));
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(createResponse({ ok: true, json: records }))
      .mockResolvedValueOnce(createResponse({ ok: true, json: [{ name: "work", commit: { sha: commitSha } }] }));
    const branches = await getBranches("owner", "repo");
    expect(branches).toHaveLength(101);
    expect(branches.at(-1)?.name).toBe("work");
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining("page=2"), expect.any(Object));
  });

  it("fails closed when the repo payload has no usable default branch", async () => {
    const callbacks = {
      onPullError: jest.fn(),
    };

    fetchWithBackoffMock
      .mockResolvedValueOnce(createResponse({ ok: true, json: {} }));

    const { result } = renderHook(() => useGitHubRepos("ghp_test_token", callbacks));

    let pulled: Awaited<ReturnType<typeof result.current.pullFromRepo>> = null;
    await act(async () => {
      pulled = await result.current.pullFromRepo("owner", "repo");
    });

    expect(pulled).toBeNull();
    expect(callbacks.onPullError).toHaveBeenCalledWith(
      expect.stringContaining("Default-Branch konnte nicht eindeutig ermittelt werden."),
    );
  });

  it("fails closed when loadDefaultBranch is called without a token", async () => {
    const { result } = renderHook(() => useGitHubRepos(null));

    await expect(result.current.loadDefaultBranch("owner", "repo")).rejects.toThrow(
      /GitHub-Token fehlt/i,
    );
  });

  it("aborts pulls honestly when a repo exceeds the hard text-file cap", async () => {
    const callbacks = {
      onPullError: jest.fn(),
    };

    fetchWithBackoffMock
      .mockResolvedValueOnce(createResponse({ ok: true, json: { default_branch: "main" } }))
      .mockResolvedValueOnce(branchResponse)
      .mockResolvedValueOnce(treeResponse(
        Array.from({ length: MAX_PULL_TEXT_FILES + 1 }, (_, index) => ({
          type: "blob", mode: "100644", path: `src/file-${index}.ts`, sha: blobSha, size: 1,
        })),
      ));

    const { result } = renderHook(() => useGitHubRepos("ghp_test_token", callbacks));
    const progress = jest.fn();

    let pulled: Awaited<ReturnType<typeof result.current.pullFromRepo>> = null;
    await act(async () => {
      pulled = await result.current.pullFromRepo("owner", "repo", progress);
    });

    expect(pulled).toBeNull();
    expect(callbacks.onPullError).toHaveBeenCalledWith(
      expect.stringContaining(`Limit ist ${MAX_PULL_TEXT_FILES}`),
    );
    expect(fetchWithBackoffMock).toHaveBeenCalledTimes(3);
    expect(fetchWithBackoffMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/graphql"),
      expect.anything(),
    );
  });

  it("binds files to the branch commit and marks unsupported content as partial", async () => {
    const text = "export default function App() { return null; }";
    fetchWithBackoffMock
      .mockResolvedValueOnce(createResponse({ ok: true, json: { default_branch: "main" } }))
      .mockResolvedValueOnce(branchResponse)
      .mockResolvedValueOnce(treeResponse([
        { type: "blob", mode: "100644", path: "src/App.tsx", sha: blobSha, size: text.length },
        { type: "blob", mode: "100644", path: "assets/logo.png", sha: blobSha, size: 1 },
      ]))
      .mockResolvedValueOnce(createResponse({
        ok: true,
        json: { data: { repository: { f0: { oid: blobSha, isBinary: false, text } } } },
      }));

    const callbacks = { onPullError: jest.fn(), onPullNoFiles: jest.fn() };
    const { result } = renderHook(() => useGitHubRepos("ghp_test_token", callbacks));
    const pulled = await result.current.pullFromRepo("owner", "repo");

    expect(pulled).toEqual({
      repo: "owner/repo", branch: "main", commitSha, status: "partial",
      files: [{ path: "src/App.tsx", content: text }],
      issues: [{ path: "assets/logo.png", reason: "unsupported" }],
    });
    expect(fetchWithBackoffMock.mock.calls[3]?.[1].body).toEqual(expect.stringContaining(commitSha));
    expect(callbacks.onPullError).not.toHaveBeenCalled();
    expect(callbacks.onPullNoFiles).not.toHaveBeenCalled();
  });

  it("reports tree truncation and failed downloads as partial, never a complete empty snapshot", async () => {
    fetchWithBackoffMock
      .mockResolvedValueOnce(branchResponse)
      .mockResolvedValueOnce(treeResponse([
        { type: "blob", mode: "100644", path: "src/App.tsx", sha: blobSha, size: 1 },
      ], true))
      .mockResolvedValueOnce(createResponse({ ok: true, json: { data: { repository: {} } } }))
      .mockResolvedValueOnce(createResponse({ ok: false, status: 403 }));
    const { result } = renderHook(() => useGitHubRepos("ghp_test_token"));
    await expect(result.current.pullFromRepo("owner", "repo", undefined, "main")).resolves.toMatchObject({
      status: "partial", files: [], issues: [
        { reason: "tree_truncated" },
        { path: "src/App.tsx", reason: "blob_unavailable" },
      ],
    });
  });
});
