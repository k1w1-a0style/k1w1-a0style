import fs from "fs";
import path from "path";

const root = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

describe("patch790 prompt-3 hardening invariants", () => {
  it("removes external regex execution from determine-ref and enforces allowlist input", () => {
    const action = read(".github/actions/determine-ref/action.yml");
    expect(action).toContain("allowed_refs_csv");
    expect(action).not.toContain("allowed_ref_regex");
    expect(action).not.toContain('[[ "$REF" =~ $ALLOWED ]]');
    expect(action).toContain('[[ "$REF" == *//* ]]');
    expect(action).toContain("Ref not in allowlist");
  });

  it("keeps CI Lite workflows on safe run names and sanitized env export", () => {
    const ciLite = read(".github/workflows/k1w1-ci-lite.yml");
    const autofix = read(".github/workflows/k1w1-ci-lite-autofix.yml");

    for (const src of [ciLite, autofix]) {
      expect(src).toContain("run-${{ github.run_id }}-${{ github.run_attempt }}");
      expect(src).not.toContain("allowed_refs_csv:");
      expect(src).toContain("printf 'JOB_ID=%s\\n'");
      expect(src).not.toContain("echo \"JOB_ID=${{ ");
      expect(src).not.toContain('RAW_JOB_ID="${{');
    }

    expect(ciLite).toContain("RAW_JOB_ID: ${{ github.event.client_payload.job_id || inputs.job_id || '' }}");
    expect(ciLite).toContain("RAW_TARGET_REF: ${{ github.event.client_payload.ref || github.event.client_payload.branch || inputs.ref || '' }}");
    expect(ciLite).toContain("RAW_TRIGGER_MODE: ${{ github.event_name }}");
    expect(ciLite).toContain("Invalid explicit TARGET_REF");
    expect(ciLite).toContain("Invalid trigger mode");
    expect(ciLite).toContain('git check-ref-format "refs/heads/$RAW_TARGET_REF"');
    expect(autofix).toContain('git check-ref-format "refs/heads/$RAW_TARGET_BRANCH"');
    expect(autofix).toContain("RAW_JOB_ID: ${{ inputs.job_id || '' }}");
    expect(autofix).toContain("RAW_TARGET_BRANCH: ${{ inputs.ref || '' }}");
    expect(autofix).toContain("Invalid explicit TARGET_BRANCH");
  });

  it("keeps workflow dispatch path fail-closed to an allowlisted workflow set", () => {
    const dispatch = read("supabase/functions/github-workflow-dispatch/index.ts");
    expect(dispatch).toContain("const ALLOWED_WORKFLOW_FILES = new Set<string>([");
    expect(dispatch).toContain("if (!ALLOWED_WORKFLOW_FILES.has(normalized))");
    expect(dispatch).toContain("Workflow alias/file is not allowlisted for dispatch.");
  });
});
