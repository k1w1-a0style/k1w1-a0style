
export type Status = "pass" | "warn" | "fail";
export type FixStepStatus = "pending" | "running" | "done" | "failed" | "skipped";

export type BuildVariant = "all" | "development" | "preview" | "production";

export type FixHistoryEntry = {
  label: string;
  at: number;
  projectId: string;
  changes: Array<{ path: string; previous: string | undefined; applied: string | undefined }>;
};

export type FixStep = {
  key: string;
  title: string;
  status: FixStepStatus;
  message?: string;
};
