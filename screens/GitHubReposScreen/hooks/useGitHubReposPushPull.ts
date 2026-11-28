import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";

import { compareLocalFilesWithRepo, getBranchHeadSha, pushFilesToRepoAdvanced } from "../../../infra/github/githubService";
import { markRepoSyncSignature } from "../../../lib/repoSyncOrchestration";
import { executePullApply } from "../utils/pullApplySemantics";
import type { PullApplyStrategy } from "../utils/pullApplySemantics";
import { resolvePushPreparation } from "../utils/pushSelectionSemantics";
import { splitFullName } from "../utils/repos";
import {
  buildPushSelectionFromLocalFiles,
  buildPushSelectionForWantedPaths,
} from "./useGitHubReposScreenHelpers";
import { getErrorMessage } from "./githubReposScreenErrorHelpers";
import type { RepoPullSnapshot } from "../../../hooks/useGitHubReposPull";
import type { ProjectData, ProjectFile } from "../../../shared/types/project";

type PullFromRepo = (
  owner: string,
  repo: string,
  onProgress?: (message: string) => void,
  branchOverride?: string | null,
  signal?: AbortSignal,
) => Promise<RepoPullSnapshot | null>;

export type PullPreviewState = {
  snapshot: RepoPullSnapshot;
  project: ProjectData;
  scope: string;
  conflicts: string[];
  remoteOnly: string[];
  updates: string[];
};

type Deps = {
  activeRepo: string | null;
  activeBranch: string | null;
  project: ProjectData | null;
  normalizedLocalFiles: ProjectFile[];
  replaceProjectFiles?: (files: ProjectFile[], guard?: (project: ProjectData) => boolean) => Promise<void>;
  refreshSyncStatus: () => Promise<void>;
  pullFromRepo: PullFromRepo;
  withCoreFiles: (files: ProjectFile[]) => ProjectFile[];
};

export function useGitHubReposPushPull(deps: Deps) {
  const {
    activeRepo,
    activeBranch,
    project,
    normalizedLocalFiles,
    replaceProjectFiles,
    refreshSyncStatus,
    pullFromRepo,
    withCoreFiles,
  } = deps;

  const scope = JSON.stringify([project?.id, activeRepo, activeBranch]);
  const contextRef = useRef({ scope, project });
  contextRef.current = { scope, project };
  const pullRequestRef = useRef<AbortController | null>(null);
  const pushIntentRef = useRef<{
    scope: string;
    project: ProjectData;
    head: Promise<{ commitSha: string } | { error: unknown }>;
  } | null>(null);

  useEffect(() => {
    return () => {
      pullRequestRef.current?.abort();
      pullRequestRef.current = null;
      pushIntentRef.current = null;
    };
  }, [scope]);

  const assertContext = useCallback((expectedScope: string, expectedProject?: ProjectData) => {
    if (contextRef.current.scope !== expectedScope ||
        (expectedProject && contextRef.current.project !== expectedProject)) {
      throw new Error("Projekt, Repo oder Branch hat sich geändert. Bitte starte den Vorgang neu.");
    }
  }, []);

  const [isPulling, setIsPulling] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [pullProgress, setPullProgress] = useState("");

  const [pushModalVisible, setPushModalVisible] = useState(false);
  const [pushCommitMessage, setPushCommitMessage] = useState("chore: sync");
  const [pushSelectedPaths, setPushSelectedPaths] = useState<Record<string, boolean>>({});

  const [pullModalVisible, setPullModalVisible] = useState(false);
  const [pullPreviewLoading, setPullPreviewLoading] = useState(false);
  const [pullPreview, setPullPreview] = useState<PullPreviewState | null>(null);
  const resetPullProgress = useCallback(() => setPullProgress(""), []);

  const handlePull = useCallback(async () => {
    // Pull now opens a preview modal (conflicts + strategy) to avoid silent overwrites.
    if (!activeRepo || !project) {
      Alert.alert("⚠️", "Kein Repo oder Projekt ausgewählt.");
      return;
    }
    const parsed = splitFullName(activeRepo);
    if (!parsed) return;

    if (pullRequestRef.current) return;
    const request = new AbortController();
    pullRequestRef.current = request;
    setPullModalVisible(true);
    setPullPreviewLoading(true);
    setPullProgress("");
    setPullPreview(null);

    try {
      const branch = (activeBranch || "").trim();
      if (!branch) {
        Alert.alert("⚠️ Pull", "Kein Branch ausgewählt.");
        setPullModalVisible(false);
        return;
      }
      const pulled = await pullFromRepo(
        parsed.owner,
        parsed.repo,
        (p: string) => { if (!request.signal.aborted) setPullProgress(p); },
        branch,
        request.signal,
      );
      if (request.signal.aborted) return;
      assertContext(scope, project);
      if (!pulled) {
        Alert.alert("⚠️ Pull", "Keine Dateien geladen.");
        setPullModalVisible(false);
        return;
      }

      if (pulled.repo.toLowerCase() !== activeRepo.toLowerCase() || pulled.branch !== branch) {
        throw new Error("Remote-Snapshot stimmt nicht mit dem ausgewählten Repo und Branch überein.");
      }

      // Build preview vs local
      const localMap = new Map<string, string>();
      for (const lf of project.files) localMap.set(lf.path, lf.content);

      const conflicts: string[] = [];
      const updates: string[] = [];
      const remoteOnly: string[] = [];

      for (const rf of pulled.files) {
        const p = String(rf.path || "");
        if (!p) continue;
        const rContent = String(rf.content ?? "");
        if (!localMap.has(p)) {
          remoteOnly.push(p);
        } else {
          const lContent = localMap.get(p) ?? "";
          if (lContent !== rContent) conflicts.push(p);
          else updates.push(p);
        }
      }

      setPullPreview({ snapshot: pulled, project, scope, conflicts, remoteOnly, updates });
    } catch (e: unknown) {
      if (request.signal.aborted) return;
      Alert.alert("❌ Pull fehlgeschlagen", getErrorMessage(e, ""));
      setPullModalVisible(false);
    } finally {
      if (pullRequestRef.current === request) {
        pullRequestRef.current = null;
        setPullPreviewLoading(false);
      }
    }
  }, [activeRepo, activeBranch, pullFromRepo, project, scope, assertContext]);

  useEffect(() => {
    setPullPreview(null);
    setPullModalVisible(false);
    setPullPreviewLoading(false);
    setPushModalVisible(false);
  }, [scope]);

  const capturePushIntent = useCallback(() => {
    const parsed = activeRepo ? splitFullName(activeRepo) : null;
    const branch = activeBranch?.trim();
    if (!parsed || !project || !branch) {
      Alert.alert("⚠️ Push", "Projekt, Repository und Branch müssen ausgewählt sein.");
      return false;
    }
    const head = getBranchHeadSha(parsed.owner, parsed.repo, branch).then(
      (commitSha) => ({ commitSha }),
      (error: unknown) => ({ error }),
    );
    pushIntentRef.current = { scope, project, head };
    return true;
  }, [activeRepo, activeBranch, project, scope]);

  const handlePush = useCallback(async () => {
    // Push now opens options (commit message + file selection).
    if (!activeRepo || !normalizedLocalFiles.length) {
      Alert.alert("⚠️", "Kein Repo/Projekt ausgewählt oder keine Dateien.");
      return;
    }
    if (!capturePushIntent()) return;
    setPushSelectedPaths(
      buildPushSelectionFromLocalFiles({
        localFiles: normalizedLocalFiles,
      }),
    );
    setPushModalVisible(true);
  }, [activeRepo, normalizedLocalFiles, capturePushIntent]);

  const openPushModalForPaths = useCallback(
    (paths: string[]) => {
      if (!activeRepo || !normalizedLocalFiles.length) {
        Alert.alert("⚠️", "Kein Repo/Projekt ausgewählt oder keine Dateien.");
        return;
      }
      const { selection, pickedCount } = buildPushSelectionForWantedPaths({
        localFiles: normalizedLocalFiles,
        wantedPaths: paths,
      });

      if (Array.isArray(paths) && paths.length > 0 && !pickedCount) {
        Alert.alert("⚠️", "Auswahl enthält keine lokalen Dateien (remote-only kann nicht gepusht werden).");
        return;
      }

      if (!capturePushIntent()) return;
      setPushSelectedPaths(selection);
      setPushModalVisible(true);
    },
    [activeRepo, normalizedLocalFiles, capturePushIntent],
  );

  const togglePushPath = useCallback((path: string) => {
    setPushSelectedPaths((prev) => ({ ...prev, [path]: !prev[path] }));
  }, []);

  const setAllPushPaths = useCallback((on: boolean) => {
    setPushSelectedPaths((prev) => {
      const next: Record<string, boolean> = {};
      for (const k of Object.keys(prev)) next[k] = on;
      return next;
    });
  }, []);

  const closePushModal = useCallback(() => {
    pushIntentRef.current = null;
    setPushModalVisible(false);
  }, []);

  const confirmPushSelected = useCallback(async () => {
    const intent = pushIntentRef.current;
    if (!activeRepo || !intent || isPushing) return;
    const parsed = splitFullName(activeRepo);
    if (!parsed) return;

    const preparation = resolvePushPreparation({
      activeBranch,
      pushSelectedPaths,
      localFiles: normalizedLocalFiles,
    });

    if (!preparation.ok) {
      Alert.alert(preparation.title, preparation.message);
      return;
    }

    const { branch, selectedFiles } = preparation;

    setIsPushing(true);
    try {
      const head = await intent.head;
      assertContext(intent.scope, intent.project);
      if ("error" in head) throw head.error;
      const pushedFiles = withCoreFiles(selectedFiles);
      const result = await pushFilesToRepoAdvanced(
        parsed.owner,
        parsed.repo,
        pushedFiles,
        {
          branch,
          message: pushCommitMessage || "chore: sync",
          expectedHeadSha: head.commitSha,
          assertContext: () => assertContext(intent.scope, intent.project),
        },
      );
      if (!result) throw new Error("Der Push enthielt keine schreibbaren Dateien.");
      const comparison = await compareLocalFilesWithRepo({
        owner: parsed.owner, repo: parsed.repo, branch, localFiles: normalizedLocalFiles, maxLocalFiles: 200,
      }).catch(() => null);
      const provenSync = comparison?.remoteSha === result.commitSha && !comparison.isPartial &&
        comparison.modified === 0 && comparison.localOnly === 0 && comparison.remoteOnly === 0;
      const metadataSaved = await markRepoSyncSignature({
        projectId: intent.project.id,
        linkedRepo: activeRepo,
        linkedBranch: branch,
        files: normalizedLocalFiles,
        remoteSha: result.commitSha,
        partial: !provenSync,
      }).then(() => true, () => false);
      if (contextRef.current.scope !== intent.scope) return;
      setPushModalVisible(false);
      await refreshSyncStatus();
      Alert.alert(
        "✅ Push erfolgreich",
        `${parsed.owner}/${parsed.repo}@${branch}\nDer Push wurde als ein konsolidierter Git-Commit übertragen.${provenSync && metadataSaved ? "" : "\nGesamtabgleich ist noch nicht bestätigt."}`,
      );
    } catch (e: unknown) {
      Alert.alert("❌ Push fehlgeschlagen", getErrorMessage(e, ""));
    } finally {
      setIsPushing(false);
    }
  }, [activeRepo, activeBranch, normalizedLocalFiles, pushSelectedPaths, pushCommitMessage, withCoreFiles, refreshSyncStatus, assertContext, isPushing]);

  const closePullModal = useCallback(() => {
    if (isPulling) return;
    pullRequestRef.current?.abort();
    pullRequestRef.current = null;
    setPullPreviewLoading(false);
    setPullModalVisible(false);
    setPullPreview(null);
    setPullProgress("");
  }, [isPulling]);

  const applyPulledFiles = useCallback(async (strategy: PullApplyStrategy) => {
    if (!pullPreview || isPulling || !replaceProjectFiles) return;
    const { snapshot, project: previewProject, scope: previewScope } = pullPreview;

    setIsPulling(true);
    try {
      assertContext(previewScope, previewProject);
      const parsed = splitFullName(snapshot.repo);
      if (!parsed) throw new Error("Remote-Snapshot enthält kein gültiges Repository.");
      const semantics = await executePullApply({
        localFiles: previewProject.files,
        remoteFiles: snapshot.files,
        snapshotStatus: snapshot.status,
        strategy,
        verifySnapshot: async () => {
          assertContext(previewScope, previewProject);
          const head = await getBranchHeadSha(parsed.owner, parsed.repo, snapshot.branch);
          assertContext(previewScope, previewProject);
          if (head !== snapshot.commitSha) {
            throw new Error("Remote-Branch hat sich seit der Pull-Vorschau geändert. Bitte lade ihn erneut.");
          }
        },
        replaceProjectFiles: (files) => replaceProjectFiles(
          files,
          (current) => current === previewProject && contextRef.current.scope === previewScope,
        ),
        markSyncSignature: async (files, partial) => {
          await markRepoSyncSignature({
            projectId: previewProject.id,
            linkedRepo: snapshot.repo,
            linkedBranch: snapshot.branch,
            remoteSha: snapshot.commitSha,
            files,
            partial,
          });
        },
        refreshSyncStatus: () => contextRef.current.scope === previewScope ? refreshSyncStatus() : Promise.resolve(),
        confirmMirrorDelete: async (semantics) => {
          if (strategy !== "mirror" || semantics.summary.localOnlyCount <= 0) return true;
          return await new Promise<boolean>((resolve) => {
            Alert.alert(
              "⚠️ Full Sync / Mirror löscht lokale-only Dateien",
              `Mirror würde ${semantics.summary.localOnlyCount} lokale-only Datei(en) löschen. Fortfahren?`,
              [
                { text: "Abbrechen", style: "cancel", onPress: () => resolve(false) },
                { text: "Ja, löschen und spiegeln", style: "destructive", onPress: () => resolve(true) },
              ],
              { cancelable: false },
            );
          });
        },
      });

      if (contextRef.current.scope !== previewScope) return;
      setPullModalVisible(false);
      setPullPreview(null);
      setPullProgress("");
      Alert.alert(semantics.messageTitle, semantics.messageBody);
    } catch (e: unknown) {
      if (getErrorMessage(e, "").includes("Mirror apply canceled by user.")) {
        Alert.alert("ℹ️ Mirror abgebrochen", "Full Sync wurde ohne Änderungen beendet.");
        return;
      }
      Alert.alert("❌ Pull Anwenden fehlgeschlagen", getErrorMessage(e, ""));
    } finally {
      setIsPulling(false);
    }
  }, [pullPreview, isPulling, replaceProjectFiles, refreshSyncStatus, assertContext]);

  return {
    // pull/push busy + progress
    isPulling,
    isPushing,
    pullProgress,
    resetPullProgress,

    // push modal + selection
    pushModalVisible,
    setPushModalVisible,
    pushCommitMessage,
    setPushCommitMessage,
    pushSelectedPaths,
    togglePushPath,
    setAllPushPaths,
    closePushModal,
    handlePush,
    openPushModalForPaths,
    confirmPushSelected,

    // pull modal + preview
    pullModalVisible,
    pullPreviewLoading,
    pullPreview,
    closePullModal,
    handlePull,
    applyPulledFiles,
  };
}
