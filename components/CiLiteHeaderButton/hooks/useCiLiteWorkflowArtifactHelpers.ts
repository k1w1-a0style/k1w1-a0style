import { WORKFLOW_CI_LITE_AUTOFIX } from "../types";

type ArtifactFetchContextInput = {
  githubRepo: string | null | undefined;
  workflowId: string | null | undefined;
  workflowRunId: number | null | undefined;
  workflowStatus: string | null | undefined;
};

export type CiLiteArtifactJson = {
  ok: boolean;
  eslint_exit?: number;
  tsc_exit?: number;
  source_commit_sha?: string;
  source_sha?: string;
  github_sha?: string;
  ref?: string;
  github_run_id?: number;
};

export const resolveCiLiteArtifactRequest = (workflowId: string): {
  artifactName: "ci-lite-logs" | "ci-lite-autofix-logs";
  filePath: "ci-logs/ci-lite-result.json" | "ci-logs/ci-lite-autofix-result.json";
} => {
  if (workflowId === WORKFLOW_CI_LITE_AUTOFIX) {
    return {
      artifactName: "ci-lite-autofix-logs",
      filePath: "ci-logs/ci-lite-autofix-result.json",
    };
  }
  return {
    artifactName: "ci-lite-logs",
    filePath: "ci-logs/ci-lite-result.json",
  };
};

export const buildArtifactFetchContextKey = (input: ArtifactFetchContextInput): string | null => {
  const repo = String(input.githubRepo ?? "").trim();
  const workflowId = String(input.workflowId ?? "").trim();
  const status = String(input.workflowStatus ?? "").trim();

  if (!repo || !workflowId || !input.workflowRunId || status !== "completed") {
    return null;
  }

  return `${repo}::${workflowId}::${String(input.workflowRunId)}`;
};

export const parseCiLiteArtifactJson = (payload: unknown): CiLiteArtifactJson => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Artifact JSON missing or invalid");
  }

  const src = payload as Record<string, unknown>;
  if (typeof src.ok !== "boolean" && src.ok !== 0 && src.ok !== 1) {
    throw new Error("Artifact JSON missing or invalid");
  }

  const readExitCode = (key: "eslint_exit" | "tsc_exit"): number | undefined => {
    const value = src[key];
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
  };
  const readString = (key: string): string | undefined => {
    const value = src[key];
    return typeof value === "string" ? value.trim() || undefined : undefined;
  };
  const runId = src.github_run_id;
  const numericRunId = typeof runId === "string" && /^\d+$/.test(runId) ? Number(runId) : runId;
  if (runId !== undefined && (
    typeof numericRunId !== "number" || !Number.isSafeInteger(numericRunId) || numericRunId < 1
  )) {
    throw new Error("Artifact JSON missing or invalid");
  }
  if (src.ref !== undefined && !readString("ref")) {
    throw new Error("Artifact JSON missing or invalid");
  }

  return {
    ok: src.ok === true || src.ok === 1,
    eslint_exit: readExitCode("eslint_exit"),
    tsc_exit: readExitCode("tsc_exit"),
    source_commit_sha: readString("source_commit_sha"),
    source_sha: readString("source_sha"),
    github_sha: readString("github_sha"),
    ...(src.ref === undefined ? {} : { ref: readString("ref") }),
    ...(typeof numericRunId === "number" ? { github_run_id: numericRunId } : {}),
  };
};

export const readCiLiteArtifactPayloadCandidate = (payload: unknown): unknown => {
  const parsed = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!parsed) return null;
  const inlineJson = parsed.json;
  if (inlineJson && typeof inlineJson === "object") {
    return inlineJson;
  }
  if (typeof parsed.text === "string") {
    try {
      return JSON.parse(parsed.text);
    } catch {
      throw new Error("Artifact JSON missing or invalid");
    }
  }
  return null;
};
