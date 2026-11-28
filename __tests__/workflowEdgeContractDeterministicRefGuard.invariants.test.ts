import fs from "node:fs";
import path from "node:path";

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");

describe("workflow edge contract guard aligns with deterministic trigger ref contract", () => {
  it("checks that dispatch uses the approved immutable commit", () => {
    const script = read("scripts/check_workflow_edge_contracts.sh");
    expect(script).toContain(`require_fixed "$TRIGGER_FLOW" 'resolveDispatchRef'`);
    expect(script).toContain(`require_fixed "$TRIGGER_FLOW" 'resolveDispatchRef(input.approvedCommitSha)'`);
    expect(script).toContain(`require_fixed "$TRIGGER_FLOW" 'source_commit_sha: ref'`);
    expect(script).not.toContain(`require_fixed "$TRIGGER_EDGE" 'ref: branch'`);
  });
});
