import React, { useState } from "react";
import { Alert } from "react-native";
import { act, render, waitFor } from "@testing-library/react-native";
import { ProjectProvider, useProject } from "../contexts/ProjectContext";
import { useChatAIChangeLifecycle } from "../hooks/chatAIFlow/useChatAIChangeLifecycle";
import type { PendingChange } from "../hooks/chatAIFlow/chatAIFlow.contracts";
import { captureProposalBase } from "../lib/chatFlowStateGuards";
import { loadProjectFromStorage, saveProjectToStorage } from "../infra/storage/projectPersistence";
import { resetMockAsyncStorage } from "./helpers/asyncStorageMockHelpers";
import { makeProjectData, makeProjectFile } from "./helpers/projectTestHelpers";

jest.mock("../hooks/useBuildStatus", () => ({
  useBuildStatus: () => ({ status: "idle", details: null, lastError: null }),
}));

const original = makeProjectData({
  files: [
    makeProjectFile("app.json", '{"expo":{"name":"App"}}'),
    makeProjectFile("old.txt", "rename me"),
    makeProjectFile("remove.txt", "delete me"),
    makeProjectFile("editor.txt", "original"),
  ],
});

let project: ReturnType<typeof useProject>;
let lifecycle: ReturnType<typeof useChatAIChangeLifecycle>;

function Harness({ proposal }: { proposal: PendingChange }) {
  project = useProject();
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(proposal);
  lifecycle = useChatAIChangeLifecycle({
    pendingChange,
    activeProjectId: project.projectData?.id ?? null,
    safe: (fn) => fn(),
    applyChatProjectChange: project.applyChatProjectChange,
    addChatMessage: () => undefined,
    hardScrollToBottom: () => undefined,
    setShowConfirmModal: () => undefined,
    setPendingChange,
  });
  return null;
}

async function mountProposal() {
  const entries = {
    files: [],
    proposedFiles: [],
    proposedDeletePaths: ["remove.txt"],
    proposedRenames: [{ from: "old.txt", to: "new.txt" }],
  };
  render(<ProjectProvider><Harness proposal={{
    ...entries,
    baseFileContents: captureProposalBase(original.files, entries),
    originProjectId: original.id,
    summary: "",
    created: [],
    updated: [],
    skipped: [],
    aiResponse: { ok: true },
  }} /></ProjectProvider>);
  await waitFor(() => expect(project.projectData?.id).toBe(original.id));
}

beforeAll(() => {
  if (!global.crypto?.subtle) {
    Object.defineProperty(global, "crypto", { value: require("crypto").webcrypto, configurable: true });
  }
});

beforeEach(async () => {
  resetMockAsyncStorage();
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  await saveProjectToStorage(original);
});

afterEach(() => {
  jest.restoreAllMocks();
});

test("chat confirmation durably deletes and renames files while preserving a separate editor change", async () => {
  await mountProposal();
  await act(async () => project.updateProjectFiles([makeProjectFile("editor.txt", "saved by editor")]));
  await act(async () => expect(await lifecycle.applyChanges()).toBe(true));

  const expected = [
    makeProjectFile("app.json", '{"expo":{"name":"App"}}'),
    makeProjectFile("editor.txt", "saved by editor"),
    makeProjectFile("new.txt", "rename me"),
  ];
  expect(project.projectData?.files).toEqual(expected);
  expect((await loadProjectFromStorage())?.files).toEqual(expected);
});

test("chat confirmation rejects a stale deletion after the editor saves the same file", async () => {
  await mountProposal();
  await act(async () => {
    const editorSave = project.updateProjectFiles([makeProjectFile("remove.txt", "new editor content")]);
    const aiConfirmation = lifecycle.applyChanges();
    await editorSave;
    expect(await aiConfirmation).toBe(false);
  });

  expect(project.projectData?.files).toEqual([
    original.files[0],
    original.files[1],
    makeProjectFile("remove.txt", "new editor content"),
    original.files[3],
  ]);
  expect((await loadProjectFromStorage())?.files).toEqual(project.projectData?.files);
});
