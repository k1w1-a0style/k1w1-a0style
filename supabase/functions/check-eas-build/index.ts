import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { githubFetch, GITHUB_API_BASE } from "../_shared/github.ts";
import { fetchReconciliationRunStateBestEffort } from "./helpers.ts";
import { handleCheckEasBuildRequest } from "./routeCore.ts";

Deno.serve((req) => handleCheckEasBuildRequest(req, {
  createSupabaseClient: (url, key) => createClient(url, key),
  discoverRunId: async ({ githubRepo, jobId, approvedCommitSha, createdAt }) => {
    const params = new URLSearchParams({ event: "repository_dispatch", per_page: "100" });
    if (createdAt && Number.isFinite(Date.parse(createdAt))) {
      params.set("created", ">=" + new Date(Date.parse(createdAt) - 60_000).toISOString());
    }
    const response = await githubFetch(
      GITHUB_API_BASE + "/repos/" + githubRepo + "/actions/workflows/k1w1-triggered-build.yml/runs?" + params.toString(),
      { method: "GET" },
    );
    if (!response.ok) throw new Error("GitHub run lookup failed (" + response.status + ")");
    const data = await response.json() as { workflow_runs?: Array<{ id: number; display_title?: string }> };
    if (!Array.isArray(data.workflow_runs)) throw new Error("Invalid GitHub run lookup response");
    const suffix = " • " + approvedCommitSha + " • job:" + jobId;
    const matches = data.workflow_runs.filter((run) => run.display_title?.endsWith(suffix));
    return matches.length === 1 && Number.isSafeInteger(matches[0].id) && matches[0].id > 0 ? matches[0].id : null;
  },
  fetchRunState: async ({ githubRepo, runId }) => {
    const [owner, repo] = githubRepo.split("/");
    return await fetchReconciliationRunStateBestEffort({
      enabled: true,
      fetchRun: async () => await githubFetch(
        `${GITHUB_API_BASE}/repos/${owner}/${repo}/actions/runs/${runId}`,
        { method: "GET" },
      ),
    });
  },
}));

