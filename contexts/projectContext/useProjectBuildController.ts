import { useCallback, useEffect, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";

import { startBuildJob } from "../../project/services/buildStartService";
import { useBuildStatus } from "../../hooks/useBuildStatus";
import { logger } from "../../lib/logger";
import { addBuildToHistory, loadBuildHistory, updateBuildInHistory } from "../../lib/buildHistoryStorage";
import {
  createBuildErrorState,
  createBuildPollingAbortState,
  createBuildQueuedStateAfterStart,
  createBuildQueuedStateForStart,
  resolveBuildHistoryWarningMessage,
  resolveBuildStartContext,
  resolveBuildStartErrorMessage,
  shouldSyncCurrentBuildFromPoll,
  type BuildSelectionSnapshot,
} from "../projectContextBuildHelpers";
import {
  mergeBuildPollIntoCurrentBuild,
  resolveBuildHistoryPollUpdate,
  type BuildHistoryStatusSnapshot,
  type CurrentBuildState,
} from "../projectContextStateHelpers";
import type { ProjectBuildControllerInput } from "./projectContext.contracts";

export function useProjectBuildController({ projectData }: ProjectBuildControllerInput) {
  const latestProjectRef = useRef(projectData);
  latestProjectRef.current = projectData;
  const [currentBuild, setCurrentBuild] = useState<CurrentBuildState | null>(null);
  const currentBuildRef = useRef<CurrentBuildState | null>(null);
  const buildStartInFlightRef = useRef(false);
  currentBuildRef.current = currentBuild;
  const activeBuildSelectionRef = useRef<BuildSelectionSnapshot | null>(null);

  const projectId = projectData?.id;
  const linkedRepo = projectData?.linkedRepo;
  const linkedBranch = projectData?.linkedBranch;
  useEffect(() => {
    if (!projectId || !linkedRepo || !linkedBranch) return;
    let cancelled = false;
    void loadBuildHistory().then((entries) => {
      if (cancelled || buildStartInFlightRef.current || currentBuildRef.current?.jobId) return;
      const entry = entries.find((item) =>
        item.projectId === projectId && item.repoName === linkedRepo && item.branch === linkedBranch &&
        (item.status === "queued" || item.status === "building"),
      );
      if (!entry) return;
      activeBuildSelectionRef.current = {
        jobId: entry.jobId, repoName: entry.repoName, branch: entry.branch, buildProfile: entry.buildProfile,
      };
      setCurrentBuild({
        ...createBuildQueuedStateAfterStart({
          previous: null, jobId: entry.jobId, githubRepo: linkedRepo, branch: linkedBranch,
          buildProfile: entry.buildProfile ?? "preview", nowIso: new Date().toISOString(),
        }),
        status: entry.status,
        startedAt: entry.startedAt,
      });
    }).catch((error: unknown) => logger.warn("Build-Historie konnte nicht wiederaufgenommen werden.", { error }));
    return () => { cancelled = true; };
  }, [projectId, linkedRepo, linkedBranch]);

  const activeJobId = currentBuild?.jobId ?? null;
  const buildPoll = useBuildStatus(activeJobId, {
    onMaxErrors: (lastError: unknown) => {
      setCurrentBuild((prev) =>
        createBuildPollingAbortState({
          previous: prev,
          lastError,
          nowIso: new Date().toISOString(),
        }),
      );
    },
  });

  const lastHistoryStatusRef = useRef<BuildHistoryStatusSnapshot | null>(null);
  const runBuildHistoryBestEffort = useCallback(
    (
      mode: "update" | "insert",
      operation: () => Promise<void>,
    ) => {
      operation().catch((historyError: unknown) => {
        logger.warn(resolveBuildHistoryWarningMessage(mode), { error: historyError });
      });
    },
    [],
  );

  useEffect(() => {
    if (!shouldSyncCurrentBuildFromPoll({ activeJobId }) || !activeJobId) return;

    const nowIso = new Date().toISOString();

    setCurrentBuild((prev) =>
      mergeBuildPollIntoCurrentBuild({
        previous: prev,
        activeJobId,
        details: buildPoll.details,
        status: buildPoll.status,
        lastError: buildPoll.lastError,
        nowIso,
      }),
    );
  }, [activeJobId, buildPoll.details, buildPoll.lastError, buildPoll.status]);

  useEffect(() => {
    if (buildPoll.lastError) return;
    const pollDetails = buildPoll.details;
    const nextHistoryUpdate = resolveBuildHistoryPollUpdate({
      activeJobId,
      details: pollDetails,
      status: buildPoll.status,
      lastSnapshot: lastHistoryStatusRef.current,
      selectionSnapshot: activeBuildSelectionRef.current,
      currentBuild: currentBuildRef.current,
    });
    if (!nextHistoryUpdate || !activeJobId || !pollDetails) return;

    lastHistoryStatusRef.current = nextHistoryUpdate.nextSnapshot;

    runBuildHistoryBestEffort("update", () =>
      updateBuildInHistory(activeJobId, nextHistoryUpdate.update),
    );
  }, [activeJobId, buildPoll.details, buildPoll.lastError, buildPoll.status, runBuildHistoryBestEffort]);

  const startBuild = useCallback(
    async (buildProfile?: string) => {
      if (buildStartInFlightRef.current) {
        throw new Error("Build-Start bereits in Vorbereitung. Bitte kurz warten.");
      }
      buildStartInFlightRef.current = true;
      try {
        const activeStatus = currentBuildRef.current?.status;
        if (activeStatus === "starting" || activeStatus === "queued" || activeStatus === "building") {
          throw new Error("Build bereits aktiv (starting/queued/building). Neuer Start ist blockiert.");
        }
        // Invariant contract marker: "Kein GitHub-Repo verknüpft."
        const buildStartContext = resolveBuildStartContext({
          project: projectData,
          requestedBuildProfile: buildProfile,
        });
        const pd = buildStartContext.project;
        const githubRepo = buildStartContext.githubRepo;
        const profile = buildStartContext.buildProfile;

        const startedAt = new Date().toISOString();
        const buildBranch = (pd.linkedBranch ?? "").trim();
        activeBuildSelectionRef.current = {
          jobId: null,
          repoName: githubRepo,
          branch: buildBranch,
          buildProfile: profile,
        };
        setCurrentBuild(
          createBuildQueuedStateForStart({
            githubRepo,
            branch: buildBranch,
            buildProfile: profile,
            startedAt,
          }),
        );

        const started = await startBuildJob({
          project: pd,
          buildProfile: profile,
          isCurrentProject: () => latestProjectRef.current === pd,
        });

        const jobId = started.jobId;
        const githubRepoResolved = started.githubRepo;
        const branchResolved = started.branch;
        activeBuildSelectionRef.current = {
          jobId,
          repoName: githubRepoResolved,
          branch: branchResolved,
          buildProfile: profile,
        };

        setCurrentBuild((prev) =>
          createBuildQueuedStateAfterStart({
            previous: prev,
            jobId,
            githubRepo: githubRepoResolved,
            branch: branchResolved,
            buildProfile: profile,
            dispatchStatus: started.dispatchStatus,
            nowIso: new Date().toISOString(),
          }),
        );

        runBuildHistoryBestEffort("insert", () =>
          addBuildToHistory({
            id: uuidv4(),
            jobId,
            repoName: githubRepoResolved,
            projectId: pd.id,
            branch: branchResolved,
            status: "queued",
            startedAt,
            buildProfile: profile,
          }),
        );

      } catch (e: unknown) {
        setCurrentBuild(
          createBuildErrorState({
            message: resolveBuildStartErrorMessage(e),
            nowIso: new Date().toISOString(),
          }),
        );
        throw e;
      } finally {
        buildStartInFlightRef.current = false;
      }
    },
    [projectData, runBuildHistoryBestEffort],
  );

  return {
    currentBuild,
    startBuild,
  };
}
