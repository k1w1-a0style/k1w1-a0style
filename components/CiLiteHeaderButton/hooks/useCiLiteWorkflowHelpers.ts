import {
  resolveCiLitePendingRunMessage,
  resolveHydratedCiLiteStepInfo,
  resolveCiLiteCompletionErrorText,
  getAutofixChainSkipReason,
  resolveCiLiteDisplaySnapshot,
  resolveCiLiteTargetRef,
  type CiLiteStepInfo,
} from "./useCiLiteWorkflowStateHelpers";
import {
  resolveCiLiteLookupFailureLabel,
  resolveCiLiteLookupTimeoutMs,
  hasCiLiteLookupTimedOut,
  getCiLiteWorkflowErrorMessage,
  resolveCiLiteWorkflowErrorFallback,
  mergeWorkflowRunLookupDiagnosis,
  resolveCiLiteLookupFailureMessage,
} from "./useCiLiteWorkflowLookupHelpers";

export {
  splitRepoFullName,
  resolveCiLiteDispatchSelection,
  resolveCiLiteSyncStateError,
  resolveCiLiteMissingJwtMessage,
  resolveCiLiteMatchedRun,
  type CiLiteDispatchSelectionResult,
  type CiLiteLookupCandidate,
} from "./useCiLiteWorkflowContracts";

export {
  resolveCiLitePendingRunMessage,
  resolveHydratedCiLiteStepInfo,
  resolveCiLiteCompletionErrorText,
  getAutofixChainSkipReason,
  resolveCiLiteDisplaySnapshot,
  resolveCiLiteTargetRef,
  resolveCiLiteLookupFailureLabel,
  resolveCiLiteLookupTimeoutMs,
  hasCiLiteLookupTimedOut,
  getCiLiteWorkflowErrorMessage,
  resolveCiLiteWorkflowErrorFallback,
  mergeWorkflowRunLookupDiagnosis,
  resolveCiLiteLookupFailureMessage,
};

export type {
  CiLiteStepInfo,
};

export const resolveCiLiteBusyState = (params: {
  dispatching: boolean;
  locatingRun: boolean;
  chainWaiting: boolean;
  logsLoading: boolean;
  workflowStatus: string | null | undefined;
}): boolean => {
  return (
    params.dispatching ||
    params.locatingRun ||
    params.chainWaiting ||
    params.logsLoading ||
    params.workflowStatus === "in_progress" ||
    params.workflowStatus === "queued"
  );
};

export const isCiLiteRunContextActive = (params: {
  dispatching: boolean;
  locatingRun: boolean;
  chainWaiting: boolean;
  runId: number | null | undefined;
}): boolean => {
  return (
    params.dispatching ||
    params.locatingRun ||
    params.chainWaiting ||
    params.runId != null
  );
};

export const resolveCiLiteLogLines = (params: {
  runId: number | null | undefined;
  logs: Array<{ message: string }> | null | undefined;
  hydratedDisplaySnapshotPresent: boolean;
  chainWaiting: boolean;
  workflowId: string;
  jobId: string | null;
}): string[] => {
  if (!params.runId) {
    if (params.hydratedDisplaySnapshotPresent) return [];
    return [
      resolveCiLitePendingRunMessage({
        chainWaiting: params.chainWaiting,
        workflowId: params.workflowId,
        jobId: params.jobId,
      }),
    ];
  }
  if (!params.logs || params.logs.length === 0) return [];
  return params.logs.map((entry) => entry.message);
};
