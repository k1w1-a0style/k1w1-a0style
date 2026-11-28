import { Buffer } from "buffer";

import { fetchWithBackoff } from "../lib/retryWithBackoff";
import { validateFilePath, Validators } from "../lib/validators";
import { githubApiUrl } from "../shared/constants/github";
import type { ProjectFile } from "../shared/types/project";
import type { UseGitHubReposCallbacks } from "./gitHubReposTypes";

type PullIssue = {
  path?: string;
  reason: "tree_truncated" | "unsupported" | "size_limit" | "blob_unavailable";
};

export type RepoPullSnapshot = {
  status: "complete" | "partial";
  repo: string;
  branch: string;
  commitSha: string;
  files: ProjectFile[];
  issues: PullIssue[];
};

type RepoBlobCandidate = { path: string; sha: string; size: number };

const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".css", ".html", ".svg", ".json",
  ".md", ".txt", ".yml", ".yaml",
]);
const TEXT_BASENAMES = new Set([
  ".gitignore", ".easignore", ".npmrc", ".prettierrc", ".prettierignore", ".editorconfig",
]);

const GRAPHQL_BLOB_BATCH_SIZE = 30;
export const MAX_PULL_TEXT_FILES = 200;
const MAX_PULL_BYTES = 2_700_000;
const GIT_SHA = /^[0-9a-f]{40}$/i;

function isAllowedTextPath(path: string): boolean {
  const name = path.split("/").pop() || "";
  const ext = name.match(/\.[^.]+$/)?.[0]?.toLowerCase() || "";
  const validation = validateFilePath(path);
  return validation.valid && validation.normalized === path &&
    (TEXT_EXTENSIONS.has(ext) || TEXT_BASENAMES.has(name));
}

const isValidTextSize = (content: string, size: number): boolean =>
  !content.includes("\0") && Buffer.from(content, "utf8").length === size;

async function readBlobText(params: {
  url: string;
  entry: RepoBlobCandidate;
  headers: Record<string, string>;
  signal?: AbortSignal;
}): Promise<string | null> {
  const response = await fetchWithBackoff(params.url, { headers: params.headers, signal: params.signal });
  if (!response.ok) return null;
  const blob = await response.json();
  if (blob?.sha !== params.entry.sha || blob.encoding !== "base64" || typeof blob.content !== "string") {
    return null;
  }
  const base64 = blob.content.replace(/\r?\n/g, "");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== params.entry.size || bytes.toString("base64") !== base64) return null;
  const text = bytes.toString("utf8");
  return isValidTextSize(text, params.entry.size) && Buffer.from(text, "utf8").toString("base64") === base64
    ? text : null;
}

async function readGraphqlBatch(params: {
  owner: string;
  repo: string;
  commitSha: string;
  entries: RepoBlobCandidate[];
  headers: Record<string, string>;
  signal?: AbortSignal;
}) {
  const fields = params.entries.map((entry, index) => {
    const expression = JSON.stringify(`${params.commitSha}:${entry.path}`);
    return `f${index}: object(expression: ${expression}) { ... on Blob { oid isBinary text } }`;
  }).join("\n");
  const response = await fetchWithBackoff(githubApiUrl("/graphql"), {
    method: "POST",
    headers: { ...params.headers, "Content-Type": "application/json" },
    signal: params.signal,
    body: JSON.stringify({
      query: `query PullRepoBlobs($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) { ${fields} }
      }`,
      variables: { owner: params.owner, repo: params.repo },
    }),
  });
  if (!response.ok) return undefined;
  const json = await response.json();
  return json?.data?.repository;
}

export async function pullRepoFiles(params: {
  token: string;
  owner: string;
  repo: string;
  branchOverride?: string | null;
  onProgress?: (message: string) => void;
  callbacks?: UseGitHubReposCallbacks;
  signal?: AbortSignal;
}): Promise<RepoPullSnapshot> {
  const repo = `${params.owner}/${params.repo}`;
  const repoPath = `/repos/${repo}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${params.token}` };
  const readJson = async (path: string, label: string) => {
    const response = await fetchWithBackoff(githubApiUrl(path), { headers, signal: params.signal });
    if (!response.ok) throw new Error(`${label} (${response.status}).`);
    return response.json();
  };

  let branch = params.branchOverride?.trim();
  if (!branch) {
    params.onProgress?.("Lade Repo-Info...");
    const info = await readJson(repoPath, "Repo-Info konnte nicht geladen werden");
    branch = typeof info?.default_branch === "string" ? info.default_branch.trim() : "";
    if (!branch) throw new Error("Default-Branch konnte nicht eindeutig ermittelt werden.");
  }

  params.onProgress?.(`Lade Dateibaum (Branch: ${branch})...`);
  const branchData = await readJson(`${repoPath}/branches/${encodeURIComponent(branch)}`, "Branch-Abruf fehlgeschlagen");
  const commitSha = branchData?.commit?.sha;
  const treeSha = branchData?.commit?.commit?.tree?.sha;
  if (typeof commitSha !== "string" || !GIT_SHA.test(commitSha) ||
      typeof treeSha !== "string" || !GIT_SHA.test(treeSha)) {
    throw new Error("Branch-Abruf lieferte keinen gültigen Commit und Dateibaum.");
  }

  const tree = await readJson(`${repoPath}/git/trees/${treeSha}?recursive=1`, "Tree-Abruf fehlgeschlagen");
  if (tree?.sha !== treeSha || !Array.isArray(tree.tree) || typeof tree.truncated !== "boolean") {
    throw new Error("Ungültige Baum-Struktur.");
  }

  const issues: PullIssue[] = [];
  if (tree.truncated) issues.push({ reason: "tree_truncated" });
  const candidates: RepoBlobCandidate[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const entry of tree.tree) {
    const { path, type, mode, sha, size } = entry ?? {};
    if (typeof path !== "string" || !path || seen.has(path) ||
        typeof sha !== "string" || !GIT_SHA.test(sha)) {
      throw new Error("Dateibaum enthält ungültige oder doppelte Einträge.");
    }
    seen.add(path);
    if (type === "tree" && mode === "040000") continue;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !isAllowedTextPath(path)) {
      issues.push({ path, reason: "unsupported" });
      continue;
    }
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Dateibaum enthält ungültige Dateigrößen.");
    if (size > Validators.constants.MAX_FILE_SIZE_BYTES) {
      issues.push({ path, reason: "size_limit" });
      continue;
    }
    totalBytes += size;
    candidates.push({ path, sha, size });
  }
  if (candidates.length > MAX_PULL_TEXT_FILES) {
    throw new Error(`Pull abgebrochen: ${candidates.length} unterstützte Textdateien, Limit ist ${MAX_PULL_TEXT_FILES}.`);
  }
  if (totalBytes > MAX_PULL_BYTES) throw new Error("Pull-Dateien überschreiten das Größenlimit.");

  const files: ProjectFile[] = [];
  for (let i = 0; i < candidates.length; i += GRAPHQL_BLOB_BATCH_SIZE) {
    const entries = candidates.slice(i, i + GRAPHQL_BLOB_BATCH_SIZE);
    params.onProgress?.(`Lade Dateien ${i + 1}–${i + entries.length} von ${candidates.length}...`);
    const graphql = await readGraphqlBatch({ ...params, commitSha, entries, headers }).catch(() => undefined);
    if (params.signal?.aborted) throw new Error("Pull wurde abgebrochen.");
    const results = await Promise.allSettled(entries.map(async (entry, index) => {
      const node = graphql?.[`f${index}`];
      if (node?.oid === entry.sha && node.isBinary === true) return { reason: "unsupported" } as const;
      if (node?.oid === entry.sha && node.isBinary === false && typeof node.text === "string" &&
          isValidTextSize(node.text, entry.size)) return { content: node.text };
      const text = await readBlobText({
        url: githubApiUrl(`${repoPath}/git/blobs/${entry.sha}`),
        entry, headers, signal: params.signal,
      });
      return text === null ? { reason: "blob_unavailable" } as const : { content: text };
    }));
    if (params.signal?.aborted) throw new Error("Pull wurde abgebrochen.");
    results.forEach((result, index) => {
      const { path } = entries[index];
      if (result.status === "fulfilled" && typeof result.value.content === "string") {
        files.push({ path, content: result.value.content });
      } else {
        issues.push({
          path,
          reason: result.status === "fulfilled" ? result.value.reason ?? "blob_unavailable" : "blob_unavailable",
        });
      }
    });
  }

  if (!files.length) params.callbacks?.onPullNoFiles?.();
  return { status: issues.length ? "partial" : "complete", repo, branch, commitSha, files, issues };
}
