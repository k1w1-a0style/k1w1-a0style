import { act, renderHook, waitFor } from "@testing-library/react-native";
import { Mutex } from "async-mutex";
import { useProjectPersistenceController } from "../contexts/projectContext/useProjectPersistenceController";
import { loadProjectFromStorage, saveProjectToStorage } from "../infra/storage/projectPersistence";
import { makeProjectData } from "./helpers/projectTestHelpers";

jest.mock("../infra/storage/projectPersistence", () => ({
  loadProjectFromStorage: jest.fn(),
  saveProjectToStorage: jest.fn(),
}));

function renderPersistence() {
  const initial = makeProjectData({ id: "initial" });
  jest.mocked(loadProjectFromStorage).mockResolvedValue(initial);
  const setProjectData = jest.fn();
  const projectDataRef = { current: null };
  const mutexRef = { current: new Mutex() };
  const isMountedRef = { current: true };
  const { result } = renderHook(() => useProjectPersistenceController({
    setProjectData, projectDataRef, mutexRef, isMountedRef,
  }));
  return { result, setProjectData, projectDataRef };
}

describe("ZIP project replacement", () => {
  beforeEach(() => jest.clearAllMocks());

  it("persists the normalized project before showing it", async () => {
    const { result, setProjectData, projectDataRef } = renderPersistence();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const imported = makeProjectData({ name: "Überraschung", slug: undefined, files: [] });
    await act(async () => {
      await result.current.importNormalizedProjectData(imported, projectDataRef.current);
    });
    const persisted = jest.mocked(saveProjectToStorage).mock.lastCall?.[0];
    expect(persisted).toMatchObject({ slug: "uberraschung", files: [expect.objectContaining({ path: "app.json" })] });
    expect(setProjectData).toHaveBeenLastCalledWith(persisted);
    expect(jest.mocked(saveProjectToStorage).mock.invocationCallOrder[0])
      .toBeLessThan(setProjectData.mock.invocationCallOrder[1]);
  });

  it("keeps edits made after the import began", async () => {
    const { result, projectDataRef } = renderPersistence();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const beforePicking = projectDataRef.current;
    await act(async () => {
      await result.current.updateProject((previous) => ({ ...previous, name: "Latest edit" }));
      await expect(result.current.importNormalizedProjectData(makeProjectData(), beforePicking))
        .rejects.toThrow(/zwischenzeitlich geändert/i);
    });
    expect(projectDataRef.current).toMatchObject({ name: "Latest edit" });
    expect(saveProjectToStorage).not.toHaveBeenCalled();
  });
});
