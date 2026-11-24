import fs from "fs";
import path from "path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

describe("release:ready contracts", () => {
  it("wires package.json release:ready to central script", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["release:ready"]).toBe("bash scripts/release_ready.sh");
  });

  it("aggregates required release gates and ampel output contract", () => {
    const script = read("scripts/release_ready.sh");

    expect(script).toContain('run_check "Node/npm version"');
    expect(script).toContain('run_check "npm lockfile consistency"');
    expect(script).toContain('run_check "Lint"');
    expect(script).toContain('run_check "Tests" "npm run test:silent" npm run -s test:silent');
    expect(script).not.toContain("--runInBand");
    expect(script).toContain('run_check "verify:release"');
    expect(script).toContain('Optionale Live-Checks');
    expect(script).toContain('Check | Status | Hinweis');
    expect(script).toContain('🔴 ROT');
    expect(script).toContain('🟡 GELB');
    expect(script).toContain('🟢 GRÜN');
  });
  it("treats executed optional live-check failures as FAIL/ROT (not SKIP)", () => {
    const script = read("scripts/release_ready.sh");

    expect(script).not.toContain('status="SKIP"');
    expect(script).not.toContain('optional check failed/skipped');
    expect(script).toContain('if [[ $exit_code -ne 0 ]]; then');
    expect(script).toContain('status="FAIL"');
    expect(script).toContain('REQUIRED_FAIL=1');
    const gate = read("scripts/check_release_readiness.sh");
    expect(gate).toContain("bash scripts/check_edge_live_contracts.sh");
    expect(gate).toContain("set -euo pipefail");
    expect(script).not.toContain("bash scripts/check_edge_live_contracts.sh");
    expect(script).toContain('CHECK_STATUS+=("SKIP")');
    expect(script).toContain('EDGE_BASE_URL und/oder EDGE_OPERATOR_JWT');
    expect(script).toContain('🔴 ROT: Mindestens ein Pflichtcheck ist fehlgeschlagen.');
  });

});
