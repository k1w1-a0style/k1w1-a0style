import { useCallback, useEffect, useRef } from "react";
import { Alert } from "react-native";
import type { Dispatch, SetStateAction } from "react";
import type { ApplyChatProjectChange } from "../../contexts/projectContext/projectContext.contracts";
import { buildChangeConfirmationText } from "../chatChangeSummary";
import {
  buildAssistantMessage,
  buildSystemMessage,
} from "../chatAIFlowChatMessageFactory";
import type { PendingChange } from "./chatAIFlow.contracts";
import type { ChatMessage } from "../../shared/types/chat";

export type UseChatAIChangeLifecycleArgs = {
  pendingChange: PendingChange | null;
  activeProjectId: string | null;
  safe: <T>(fn: () => T) => T | undefined;
  applyChatProjectChange: ApplyChatProjectChange;
  addChatMessage: (message: ChatMessage) => void;
  hardScrollToBottom: (animated: boolean) => void;
  setShowConfirmModal: (value: boolean) => void;
  setPendingChange: Dispatch<SetStateAction<PendingChange | null>>;
};

export const useChatAIChangeLifecycle = ({
  pendingChange,
  activeProjectId,
  safe,
  applyChatProjectChange,
  addChatMessage,
  hardScrollToBottom,
  setShowConfirmModal,
  setPendingChange,
}: UseChatAIChangeLifecycleArgs) => {
  const activeProjectRef = useRef(activeProjectId);
  const latestPendingRef = useRef(pendingChange);
  const scrollFrameRef = useRef<number | null>(null);
  activeProjectRef.current = activeProjectId;
  latestPendingRef.current = pendingChange;
  useEffect(() => () => {
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
  }, []);

  const applyChanges = useCallback(async () => {
    if (!pendingChange) return false;
    if (
      pendingChange.originProjectId !== undefined &&
      pendingChange.originProjectId !== activeProjectId
    ) {
      safe(() => setShowConfirmModal(false));
      safe(() => setPendingChange(null));
      addChatMessage(
        buildSystemMessage(
          "⚠️ Dieser Aenderungsvorschlag gehoert zu einem anderen Projekt und wurde verworfen.",
          { stateDrift: true },
        ),
      );
      return false;
    }

    safe(() => setShowConfirmModal(false));

    try {
      const { applyResult, driftDetected } = await applyChatProjectChange(
        activeProjectId,
        pendingChange,
      );

      if (activeProjectRef.current !== activeProjectId || !safe(() => true)) return false;

      if (driftDetected) {
        addChatMessage(
          buildSystemMessage(
            "ℹ️ Projektzustand hat sich seit dem KI-Vorschlag geändert. Änderungen wurden auf den aktuellen Stand neu angewendet.",
            { stateDrift: true },
          ),
        );
      }

      const confirmationText = buildChangeConfirmationText({
        ...pendingChange,
        files: applyResult.files,
        created: applyResult.created,
        updated: applyResult.updated,
        skipped: applyResult.skipped,
        deleted: applyResult.deleted ?? pendingChange.deleted,
        renamed: applyResult.renamed ?? pendingChange.renamed,
        errors: applyResult.errors ?? pendingChange.errors,
      });

      addChatMessage(
        buildAssistantMessage(confirmationText, {
          provider: pendingChange.aiResponse?.provider || "system",
        }),
      );

      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        hardScrollToBottom(true);
      });
      return true;
    } catch (e: unknown) {
      if (activeProjectRef.current !== activeProjectId || !safe(() => true)) return false;
      const error = e instanceof Error ? e : new Error(String(e));
      Alert.alert(
        "Fehler beim Anwenden",
        error.message || "Änderungen konnten nicht angewendet werden.",
      );
      addChatMessage(
        buildSystemMessage(
          `⚠️ Fehler beim Anwenden der Änderungen: ${error.message || "Unbekannt"}`,
          { error: true },
        ),
      );
      return false;
    } finally {
      if (latestPendingRef.current === pendingChange) safe(() => setPendingChange(null));
    }
  }, [
    addChatMessage,
    activeProjectId,
    hardScrollToBottom,
    pendingChange,
    safe,
    setPendingChange,
    setShowConfirmModal,
    applyChatProjectChange,
  ]);

  const rejectChanges = useCallback(() => {
    addChatMessage(
      buildSystemMessage("❌ Änderungen wurden abgelehnt. Keine Dateien wurden geändert."),
    );
    safe(() => setShowConfirmModal(false));
    safe(() => setPendingChange(null));
  }, [addChatMessage, safe, setPendingChange, setShowConfirmModal]);

  return { applyChanges, rejectChanges };
};
