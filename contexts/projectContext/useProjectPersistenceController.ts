import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState } from "react-native";
import { v4 as uuidv4 } from "uuid";

import { logger } from "../../lib/logger";
import { loadTemplateFromFile } from "../../project/services/templateLoader";
import type { ProjectData } from "../../shared/types/project";
import { loadProjectFromStorage, saveProjectToStorage } from "../../infra/storage/projectPersistence";
import { resolveEffectiveTemplateId } from "../../lib/diagnostics/templates";
import {
  createAppStateSaveHandler,
  createProjectSaveScheduler,
  runWithProjectLoading,
  initializeProjectData,
} from "../projectContextPersistenceHelpers";
import { resolveProjectContextErrorMessage, resolveTemplateMode } from "../projectContextStateHelpers";
import { buildProjectForCreation, normalizeLoadedProjectData } from "../projectContextHelpers";
import type {
  ProjectPersistenceControllerInput,
  ProjectLockRunner,
  ReplaceProjectDataFn,
  UpdateProjectFn,
} from "./projectContext.contracts";

const SAVE_DEBOUNCE_MS = 500;

export function useProjectPersistenceController({
  setProjectData,
  projectDataRef,
  isMountedRef,
  mutexRef,
}: ProjectPersistenceControllerInput) {
  const [isLoading, setIsLoading] = useState(true);
  const [isRecoveryMode, setIsRecoveryMode] = useState(false);
  const [recoveryModeReason, setRecoveryModeReason] = useState<string | null>(null);
  const reportedSaveError = useRef(false);
  const persistenceWriteBlockedRef = useRef(false);

  const persistProjectToStorage = useCallback(async (project: ProjectData) => {
    if (persistenceWriteBlockedRef.current || project !== projectDataRef.current) return;
    await saveProjectToStorage(project);
    reportedSaveError.current = false;
  }, [projectDataRef]);

  const reportSaveError = useCallback((error: unknown) => {
    logger.error("[ProjectContext] Speichern fehlgeschlagen", { error });
    if (!isMountedRef.current || reportedSaveError.current) return;
    reportedSaveError.current = true;
    Alert.alert("Projekt konnte nicht gespeichert werden", "Die Änderungen sind noch geöffnet.", [
      { text: "Später", style: "cancel" },
      {
        text: "Erneut speichern",
        onPress: () => {
          const current = projectDataRef.current;
          if (!current || !isMountedRef.current || persistenceWriteBlockedRef.current) return;
          reportedSaveError.current = false;
          persistenceSchedulerRef.current.queueSave(current);
        },
      },
    ]);
  }, [isMountedRef, projectDataRef]);

  const persistenceSchedulerRef = useRef(
    createProjectSaveScheduler({
      clearTimeoutFn: clearTimeout,
      setTimeoutFn: setTimeout,
      debounceMs: SAVE_DEBOUNCE_MS,
      saveProjectToStorage: (project) => persistProjectToStorage(project),
      onSaveError: reportSaveError,
      canPersist: () => !persistenceWriteBlockedRef.current,
    }),
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, [isMountedRef]);

  const setIsLoadingSafe = useCallback((nextValue: boolean) => {
    if (!isMountedRef.current) return;
    setIsLoading(nextValue);
  }, [isMountedRef]);

  const clearPendingSave = useCallback(() => {
    persistenceSchedulerRef.current.clearPendingSave();
  }, []);

  const debouncedSave = useCallback((project: ProjectData) => {
    persistenceSchedulerRef.current.queueSave(project);
  }, []);

  const runWithProjectLock: ProjectLockRunner = useCallback(async (task) => {
    const release = await mutexRef.current.acquire();
    try {
      await task();
    } finally {
      release();
    }
  }, [mutexRef]);

  const publishProject = useCallback((project: ProjectData) => {
    projectDataRef.current = project;
    if (isMountedRef.current) setProjectData(project);
  }, [isMountedRef, projectDataRef, setProjectData]);

  const commitBeforePublish = useCallback(async (project: ProjectData, options?: { replace?: boolean; recover?: boolean }) => {
    const previous = projectDataRef.current;
    const hadPendingSave = persistenceSchedulerRef.current.getPendingTimeout() !== null;
    clearPendingSave();
    try {
      if (options) await saveProjectToStorage(project, options);
      else await saveProjectToStorage(project);
    } catch (error) {
      if (hadPendingSave && previous && !persistenceWriteBlockedRef.current) debouncedSave(previous);
      throw error;
    }
    reportedSaveError.current = false;
    publishProject(project);
  }, [clearPendingSave, debouncedSave, projectDataRef, publishProject]);

  const updateProject: UpdateProjectFn = useCallback(async (updater, options) => {
    await runWithProjectLock(async () => {
      const previous = projectDataRef.current;
      if (!previous) {
        if (options?.durable) throw new Error("Kein aktives Projekt.");
        return;
      }
      const updated = updater(previous);
      if (updated === previous) return;
      const previousRevision = Date.parse(previous.lastModified);
      const revision = Number.isFinite(previousRevision) ? Math.max(Date.now(), previousRevision + 1) : Date.now();
      const next = { ...updated, lastModified: new Date(revision).toISOString() };
      if (options?.durable) {
        if (persistenceWriteBlockedRef.current) {
          throw new Error("Projekt-Wiederherstellung erforderlich. Änderungen können nicht gespeichert werden.");
        }
        await commitBeforePublish(next);
      } else {
        publishProject(next);
        if (!persistenceWriteBlockedRef.current) debouncedSave(next);
      }
    });
  }, [commitBeforePublish, debouncedSave, projectDataRef, publishProject, runWithProjectLock]);

  const replaceProjectData: ReplaceProjectDataFn = useCallback(async (nextProject, expectedProject) => {
    await runWithProjectLock(async () => {
      if (expectedProject !== undefined && expectedProject !== projectDataRef.current) {
        throw new Error("Das aktive Projekt wurde zwischenzeitlich geändert. Bitte Vorgang wiederholen.");
      }
      await commitBeforePublish(nextProject, { replace: true, recover: persistenceWriteBlockedRef.current });
      persistenceWriteBlockedRef.current = false;
      setIsRecoveryMode(false);
      setRecoveryModeReason(null);
    });
  }, [commitBeforePublish, runWithProjectLock]);

  useEffect(() => {
    const initializeProject = async () => {
      try {
        logger.info("APP START (ProjectContext)");
        const initialized = await initializeProjectData({
          loadProjectFromStorage,
          loadTemplateFromFile,
          saveProjectToStorage,
          createProjectId: () => uuidv4(),
        });
        if (!isMountedRef.current) return;
        publishProject(initialized.project);
        if (initialized.source === "storage") {
          persistenceWriteBlockedRef.current = false;
          setIsRecoveryMode(false);
          setRecoveryModeReason(null);
          logger.info("📖 Projekt geladen:", initialized.project.name);
        } else if (initialized.source === "recovery-template") {
          persistenceWriteBlockedRef.current = true;
          setIsRecoveryMode(true);
          setRecoveryModeReason(
            initialized.recoveryError ??
              "Der Projektstand ist nicht verfügbar. Die Wiederherstellung oder ein bestätigter Ersatz ist erforderlich.",
          );
          logger.error("[ProjectContext] Projektstand konnte nicht geladen oder gespeichert werden; Recovery-Template aktiv.", {
            reason: initialized.recoveryError ?? "unknown",
          });
          Alert.alert(
            "Projekt-Wiederherstellung erforderlich",
            initialized.recoveryError ??
              "Ein temporäres Projekt wurde geöffnet. Gespeicherte Projektdaten bleiben für die Wiederherstellung erhalten.",
          );
        } else {
          persistenceWriteBlockedRef.current = false;
          setIsRecoveryMode(false);
          setRecoveryModeReason(null);
          logger.info("Kein Projekt gefunden, lade neues Template...");
          logger.info("Neues Template-Projekt erstellt und gespeichert.");
        }
      } catch (error) {
        logger.error("[ProjectContext] App-Start Ladefehler", { error });
      } finally {
        setIsLoadingSafe(false);
      }
    };

    void initializeProject();
  }, [isMountedRef, publishProject, setIsLoadingSafe]);

  useEffect(() => {
    const handleAppStateChange = createAppStateSaveHandler({
      flushForAppState: async (nextState) => {
        let didSave = false;
        await runWithProjectLock(async () => {
          didSave = await persistenceSchedulerRef.current.flushForAppState(nextState, projectDataRef.current);
        });
        return didSave;
      },
      getProjectData: () => projectDataRef.current,
      onBeforeFlush: () => {
        logger.info("🔄 App geht in Background, flushe ausstehende Saves...");
      },
      onAfterFlush: (didSave) => {
        if (didSave) {
          logger.info("✅ Background-Save erfolgreich");
        }
      },
      onFlushError: reportSaveError,
    });

    const subscription = AppState.addEventListener("change", handleAppStateChange);
    return () => subscription.remove();
  }, [projectDataRef, reportSaveError, runWithProjectLock]);

  useEffect(() => () => clearPendingSave(), [clearPendingSave]);

  const createNewProject = useCallback(async () => {
    Alert.alert(
      "Neues Projekt",
      "Möchtest du ein neues Projekt erstellen? Der aktuelle Chat und alle Dateien werden zurückgesetzt.",
      [
        { text: "Abbrechen", style: "cancel" },
        {
          text: "Neu erstellen",
          style: "destructive",
          onPress: async () => {
            try {
              await runWithProjectLoading({
                setLoading: setIsLoadingSafe,
                task: async () => {
                  const currentProjectData = projectDataRef.current;
                  const mode = resolveTemplateMode(currentProjectData?.templateId);
                  const { effective } = resolveEffectiveTemplateId(
                    mode,
                    currentProjectData?.files || [],
                  );
                  const templateFiles = await loadTemplateFromFile(effective);
                  const newProject: ProjectData = {
                    ...buildProjectForCreation({
                      id: uuidv4(),
                      files: templateFiles,
                      templateId: mode,
                      effectiveTemplateId: effective,
                      preferredPreviewMode:
                        currentProjectData?.preferredPreviewMode ?? "supabase",
                    }),
                    lastPreview: null,
                  };

                  await replaceProjectData(newProject, currentProjectData);

                  Alert.alert("Erfolg", "Neues Projekt wurde erstellt!");
                  logger.info("✅ Neues Projekt erstellt und gespeichert.");
                },
              });
            } catch (error: unknown) {
              Alert.alert(
                "Fehler",
                resolveProjectContextErrorMessage(
                  error,
                  "Projekt konnte nicht erstellt werden",
                ),
              );
            }
          },
        },
      ],
    );
  }, [projectDataRef, replaceProjectData, setIsLoadingSafe]);

  const importNormalizedProjectData = useCallback(async (project: ProjectData, expectedProject: ProjectData | null) => {
    const normalizedProject = normalizeLoadedProjectData(project);
    await replaceProjectData(normalizedProject, expectedProject);
    return normalizedProject;
  }, [replaceProjectData]);

  return {
    isLoading,
    isRecoveryMode,
    recoveryModeReason,
    setIsLoadingSafe,
    updateProject,
    replaceProjectData,
    runWithProjectLock,
    clearPendingSave,
    debouncedSave,
    createNewProject,
    importNormalizedProjectData,
  };
}
