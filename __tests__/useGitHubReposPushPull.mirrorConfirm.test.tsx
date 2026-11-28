import React, { type PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { Alert, type AlertButton } from "react-native";
import { ProjectProvider, useProject } from "../contexts/ProjectContext";
import { loadProjectFromStorage, saveProjectToStorage } from "../infra/storage/projectPersistence";
import { useGitHubReposPushPull } from "../screens/GitHubReposScreen/hooks/useGitHubReposPushPull";
import { makeProjectData } from "./helpers/projectTestHelpers";

const mockMarkRepoSyncSignature = jest.fn();
const mockGetBranchHeadSha = jest.fn();
jest.mock("../lib/repoSyncOrchestration", () => ({
  ...jest.requireActual("../lib/repoSyncOrchestration"),
  markRepoSyncSignature: (...args: unknown[]) => mockMarkRepoSyncSignature(...args),
}));
jest.mock("../infra/github/githubService", () => ({
  getBranchHeadSha: (...args: unknown[]) => mockGetBranchHeadSha(...args),
  getGitHubToken: jest.fn(async () => null),
}));
jest.mock("../infra/storage/projectPersistence", () => ({
  loadProjectFromStorage: jest.fn(),
  saveProjectToStorage: jest.fn(),
}));
jest.mock("../hooks/useBuildStatus", () => ({
  useBuildStatus: () => ({ status: "idle", details: null, lastError: null }),
}));

const mockLoadProject = jest.mocked(loadProjectFromStorage);
const mockSaveProject = jest.mocked(saveProjectToStorage);
const sha = "a".repeat(40);
const remoteFiles = [{ path: "App.tsx", content: "remote" }];
const localFiles = [
  { path: "App.tsx", content: "local" },
  { path: "local-only.ts", content: "remove" },
];
const project = makeProjectData({ files: localFiles });
const completeSnapshot = {
  status: "complete" as const, repo: "owner/repo", branch: "main", commitSha: sha, files: remoteFiles, issues: [],
};

function selectMirrorOption(style: "cancel" | "destructive") {
  return jest.spyOn(Alert, "alert").mockImplementation((title: string, _message?: string, buttons?: AlertButton[]) => {
    if (title.includes("Mirror löscht")) buttons?.find((entry) => entry.style === style)?.onPress?.();
  });
}

describe("useGitHubReposPushPull mirror confirmation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBranchHeadSha.mockResolvedValue(sha);
  });
  afterEach(() => jest.restoreAllMocks());

  it("stops mirror apply strictly when destructive confirmation is canceled", async () => {
    selectMirrorOption("cancel");
    const replaceProjectFiles = jest.fn(async () => undefined);
    const refreshSyncStatus = jest.fn(async () => undefined);
    const { result } = renderHook(() => useGitHubReposPushPull({
      activeRepo: "owner/repo", activeBranch: "main", project,
      normalizedLocalFiles: localFiles, replaceProjectFiles, refreshSyncStatus,
      pullFromRepo: async () => completeSnapshot, withCoreFiles: (files) => files,
    }));

    await act(async () => { await result.current.handlePull(); });
    await waitFor(() => expect(result.current.pullPreview).not.toBeNull());
    await act(async () => { await result.current.applyPulledFiles("mirror"); });

    expect(replaceProjectFiles).not.toHaveBeenCalled();
    expect(mockMarkRepoSyncSignature).not.toHaveBeenCalled();
    expect(refreshSyncStatus).not.toHaveBeenCalled();
  });

  it("persists the exact confirmed snapshot, excluding local-only paths, and reloads it after restart", async () => {
    selectMirrorOption("destructive");
    let persistedProject = project;
    mockLoadProject.mockImplementation(async () => persistedProject);
    mockSaveProject.mockImplementation(async (next) => { persistedProject = next; });
    function Wrapper({ children }: PropsWithChildren) {
      return <ProjectProvider>{children}</ProjectProvider>;
    }
    const { result, unmount } = renderHook(() => {
      const { projectData, replaceProjectFiles } = useProject();
      return {
        files: projectData?.files,
        ...useGitHubReposPushPull({
          activeRepo: "owner/repo", activeBranch: "main", project: projectData,
          normalizedLocalFiles: localFiles, replaceProjectFiles,
          refreshSyncStatus: async () => undefined,
          pullFromRepo: async () => completeSnapshot, withCoreFiles: (files) => files,
        }),
      };
    }, { wrapper: Wrapper });
    await waitFor(() => expect(result.current.files).toEqual(localFiles));
    await act(async () => { await result.current.handlePull(); });
    await act(async () => { await result.current.applyPulledFiles("mirror"); });
    await waitFor(() => expect(result.current.files).toEqual(remoteFiles));
    expect(persistedProject.files).toEqual(remoteFiles);
    unmount();
    const restarted = renderHook(() => useProject(), { wrapper: Wrapper });
    await waitFor(() => expect(restarted.result.current.projectData?.files).toEqual(remoteFiles));
    expect(mockMarkRepoSyncSignature).toHaveBeenCalledWith(expect.objectContaining({ remoteSha: sha, partial: false }));
  });

  it("rejects a changed remote branch after the preview before writing", async () => {
    selectMirrorOption("destructive");
    const replaceProjectFiles = jest.fn(async () => undefined);
    const { result } = renderHook(() => useGitHubReposPushPull({
      activeRepo: "owner/repo", activeBranch: "main", project,
      normalizedLocalFiles: localFiles, replaceProjectFiles,
      refreshSyncStatus: jest.fn(async () => undefined),
      pullFromRepo: async () => completeSnapshot, withCoreFiles: (files) => files,
    }));
    await act(async () => { await result.current.handlePull(); });
    mockGetBranchHeadSha.mockResolvedValue("b".repeat(40));
    await act(async () => { await result.current.applyPulledFiles("mirror"); });
    expect(replaceProjectFiles).not.toHaveBeenCalled();
    expect(mockMarkRepoSyncSignature).not.toHaveBeenCalled();
  });
  it("discards confirmation after selecting a different project", async () => {
    let confirm: (() => void) | undefined;
    jest.spyOn(Alert, "alert").mockImplementation((title, _message, buttons) => {
      if (title.includes("Mirror löscht")) confirm = buttons?.find((entry) => entry.style === "destructive")?.onPress;
    });
    const replaceProjectFiles = jest.fn(async () => undefined);
    const { result, rerender } = renderHook(
      (current: typeof project) => useGitHubReposPushPull({
        activeRepo: "owner/repo", activeBranch: "main", project: current,
        normalizedLocalFiles: localFiles, replaceProjectFiles,
        refreshSyncStatus: async () => undefined,
        pullFromRepo: async () => completeSnapshot, withCoreFiles: (files) => files,
      }),
      { initialProps: project },
    );
    await act(async () => { await result.current.handlePull(); });
    let applying: Promise<void> | undefined;
    act(() => { applying = result.current.applyPulledFiles("mirror"); });
    expect(confirm).toBeDefined();
    rerender(makeProjectData({ id: "different", files: localFiles }));
    await act(async () => {
      confirm?.();
      await applying;
    });
    expect(mockGetBranchHeadSha).not.toHaveBeenCalled();
    expect(replaceProjectFiles).not.toHaveBeenCalled();
  });
});
