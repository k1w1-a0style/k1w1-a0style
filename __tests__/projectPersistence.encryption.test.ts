import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

import { loadProjectFromStorage, saveProjectToStorage } from "../infra/storage/projectPersistence";
import { PROJECT_STORAGE_CHUNK_KEY_PREFIX, PROJECT_STORAGE_KEY } from "../infra/storage/persistenceHelpers";
import { makeProjectData, makeProjectFile } from "./helpers/projectTestHelpers";
import { resetMockAsyncStorage, seedMockAsyncStorage } from "./helpers/asyncStorageMockHelpers";

jest.mock("uuid", () => {
  let generation = 0;
  return { v4: () => "00000000-0000-4000-8000-" + String(++generation).padStart(12, "0") };
});

jest.mock("../lib/chatPrivacySettings", () => ({
  loadChatHistorySettings: jest.fn(async () => ({ persist: true, retention: 10_000 })),
}));

beforeAll(() => {
  if (!global.crypto?.subtle) {
    Object.defineProperty(global, "crypto", {
      value: require("crypto").webcrypto,
      configurable: true,
    });
  }
});

type SecureStoreMock = typeof SecureStore & {
  __resetMockStorage?: () => void;
  __setMockStorage?: (next: Record<string, string>) => void;
};

function resetMockSecureStore() {
  (SecureStore as SecureStoreMock).__resetMockStorage?.();
}

describe("project persistence encryption", () => {
  beforeEach(() => {
    resetMockAsyncStorage();
    resetMockSecureStore();
    jest.clearAllMocks();
  });

  it("stores encrypted project blobs instead of plaintext JSON", async () => {
    const project = makeProjectData({
      name: "Encrypted Project",
      files: [makeProjectFile("App.tsx", "export default function App() { return null; }")],
      chatHistory: [],
    });

    await saveProjectToStorage(project);

    const stored = await AsyncStorage.getItem(PROJECT_STORAGE_KEY);
    expect(stored).toContain('"type":"k1w1-project-storage"');
    expect(stored).not.toContain("Encrypted Project");
    expect(stored).not.toContain("App.tsx");
  });

  it("round-trips encrypted project storage", async () => {
    const project = makeProjectData({
      name: "Roundtrip",
      files: [makeProjectFile("src/index.ts", "console.log('ok');")],
      chatHistory: [],
    });

    await saveProjectToStorage(project);
    const restored = await loadProjectFromStorage();

    expect(restored?.name).toBe("Roundtrip");
    expect(restored?.files?.[0]?.path).toBe("src/index.ts");
  });

  it("stores large encrypted payloads in chunks and round-trips correctly", async () => {
    const largeContent = "x".repeat(2_250_000);
    const project = makeProjectData({
      name: "Chunked Roundtrip",
      files: [makeProjectFile("src/large.txt", largeContent)],
      chatHistory: [],
    });

    await saveProjectToStorage(project);
    const rootPayload = await AsyncStorage.getItem(PROJECT_STORAGE_KEY);
    expect(rootPayload).toContain('"type":"k1w1-project-storage-chunk-manifest"');

    const allKeys = await AsyncStorage.getAllKeys();
    const chunkKeys = allKeys.filter((key) => key.startsWith(PROJECT_STORAGE_CHUNK_KEY_PREFIX));
    expect(chunkKeys.length).toBeGreaterThan(1);

    const restored = await loadProjectFromStorage();
    expect(restored?.name).toBe("Chunked Roundtrip");
    expect(restored?.files?.[0]?.content).toBe(largeContent);
  });

  it("fails closed with explicit recovery error when chunk manifest exists but a chunk is missing", async () => {
    const project = makeProjectData({
      name: "Chunk Missing",
      files: [makeProjectFile("src/large.txt", "x".repeat(2_250_000))],
      chatHistory: [],
    });

    await saveProjectToStorage(project);
    const manifest = JSON.parse((await AsyncStorage.getItem(PROJECT_STORAGE_KEY))!);
    await AsyncStorage.removeItem(`${manifest.chunkKeyPrefix}1`);
    jest.clearAllMocks();

    await expect(loadProjectFromStorage()).rejects.toThrow(/beschaedigt|unlesbar|unvollstaendig/i);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    expect(AsyncStorage.multiSet).not.toHaveBeenCalled();
  });

  it("round-trips encrypted payloads with non-BMP unicode safely", async () => {
    const emojiPayload = "🧪".repeat(275_000);
    const project = makeProjectData({
      name: "Encrypted Emoji Chunked",
      files: [makeProjectFile("src/emoji.txt", emojiPayload)],
      chatHistory: [],
    });

    await saveProjectToStorage(project);

    const rootPayload = await AsyncStorage.getItem(PROJECT_STORAGE_KEY);
    expect(rootPayload).toContain('"type":"k1w1-project-storage-chunk-manifest"');

    const restored = await loadProjectFromStorage();
    expect(restored?.files?.[0]?.content).toBe(emojiPayload);
  });

  it("loads legacy plaintext storage and opportunistically migrates it to encrypted storage", async () => {
    const legacyProject = makeProjectData({
      name: "Legacy Plaintext",
      files: [makeProjectFile("README.md", "legacy")],
      chatHistory: [],
    });

    seedMockAsyncStorage({
      [PROJECT_STORAGE_KEY]: JSON.stringify(legacyProject),
    });

    const restored = await loadProjectFromStorage();
    expect(restored?.name).toBe("Legacy Plaintext");

    await Promise.resolve();
    await Promise.resolve();

    const migrated = await AsyncStorage.getItem(PROJECT_STORAGE_KEY);
    expect(migrated).toContain('"type":"k1w1-project-storage"');
    expect(migrated).not.toContain("Legacy Plaintext");
  });

  it("throws an explicit recovery error for encrypted payloads with wrong decrypt key", async () => {
    const project = makeProjectData({
      name: "Encrypted Recovery",
      files: [makeProjectFile("src/recovery.ts", "export const x = 1;")],
      chatHistory: [],
    });

    await saveProjectToStorage(project);
    resetMockSecureStore();
    jest.clearAllMocks();

    await expect(loadProjectFromStorage()).rejects.toThrow(
      /Verschluesseltes Projekt konnte nicht entschluesselt werden/i,
    );
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it("does not rekey on read when secure store key is malformed", async () => {
    const project = makeProjectData({
      name: "No Rekey On Read",
      files: [makeProjectFile("src/rekey.ts", "export const guard = true;")],
      chatHistory: [],
    });

    await saveProjectToStorage(project);
    const secureStore = SecureStore as SecureStoreMock;
    secureStore.__setMockStorage?.({
      k1w1_project_storage_key_v1: "broken-key",
    });
    jest.clearAllMocks();

    await expect(loadProjectFromStorage()).rejects.toThrow(/entschluesselt werden/i);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it("treats corrupt plaintext payload as recovery error instead of empty storage", async () => {
    seedMockAsyncStorage({
      [PROJECT_STORAGE_KEY]: "{invalid-json",
    });

    await expect(loadProjectFromStorage()).rejects.toThrow(/unverschluesselter Projektstand ist beschaedigt/i);
  });

  it("preserves the previous project when secure store key read rejects during encrypt", async () => {
    const project = makeProjectData({
      name: "Encrypt Read Failure",
      files: [makeProjectFile("src/fail-closed.ts", "export const failClosed = true;")],
      chatHistory: [],
    });

    (SecureStore.getItemAsync as jest.Mock).mockRejectedValueOnce(new Error("securestore read failed"));

    await expect(saveProjectToStorage(project)).rejects.toThrow(/verschlüss|gespeichert/i);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(PROJECT_STORAGE_KEY)).toBe(null);
  });

  it("retains all previous chunks when switching the active manifest fails", async () => {
    const old = makeProjectData({ files: [makeProjectFile("old.txt", "a".repeat(800_000))] });
    await saveProjectToStorage(old);
    (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error("interrupted before manifest commit"));

    const next = { ...old, files: [makeProjectFile("new.txt", "b".repeat(900_000))] };
    await expect(saveProjectToStorage(next)).rejects.toThrow(/gespeichert/i);
    expect((await loadProjectFromStorage())?.files).toEqual(old.files);
  });

  it("propagates a storage read failure instead of reporting an absent project", async () => {
    (AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(new Error("database unavailable"));
    await expect(loadProjectFromStorage()).rejects.toThrow(/gelesen|unlesbar/i);
  });

  it("serializes overlapping saves, with the latest requested snapshot active", async () => {
    const first = makeProjectData({ name: "first" });
    const next = { ...first, name: "next" };
    await Promise.all([saveProjectToStorage(first), saveProjectToStorage(next)]);
    expect((await loadProjectFromStorage())?.name).toBe("next");
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  });


  it("rejects previously captured revisions and projects while preserving the current save", async () => {
    const current = makeProjectData({ id: "active", name: "Current", lastModified: "2026-11-01T12:00:00.000Z" });
    await saveProjectToStorage(current);
    await expect(saveProjectToStorage({ ...current, lastModified: "2026-11-01T11:00:00.000Z" }))
      .rejects.toThrow(/neuerer Stand/i);
    await expect(saveProjectToStorage({ ...current, id: "old" })).rejects.toThrow(/nicht mehr aktiv/i);
    expect((await loadProjectFromStorage())?.id).toBe("active");
  });


  it("assigns and persists a project identity when reading a legacy project without one", async () => {
    const oldProject = makeProjectData({ id: undefined });
    seedMockAsyncStorage({ [PROJECT_STORAGE_KEY]: JSON.stringify(oldProject) });
    const firstLoad = await loadProjectFromStorage();
    expect(firstLoad?.id).toEqual(expect.any(String));
    expect((await loadProjectFromStorage())?.id).toBe(firstLoad?.id);
  });

});
