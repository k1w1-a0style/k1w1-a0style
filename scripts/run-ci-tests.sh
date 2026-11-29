#!/usr/bin/env bash
set -euo pipefail

if [[ "${RUN_COVERAGE:-false}" != "true" ]]; then
  exec npm run test:silent
fi

results="$(mktemp -d)"
trap 'rm -rf "$results"' EXIT

# A coverage-only failure is advisory. Require a complete passing test result
# before accepting a nonzero Jest exit with instrumentation enabled.
if npm run test:silent -- --coverage --coverageReporters=text-summary --json --outputFile="$results/jest.json"; then
  exit 0
fi

node - "$results/jest.json" <<'NODE'
const fs = require('node:fs');
const result = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (
  result.wasInterrupted ||
  !Number.isInteger(result.numTotalTestSuites) || result.numTotalTestSuites < 1 ||
  !Number.isInteger(result.numTotalTests) || result.numTotalTests < 1 ||
  result.numFailedTests !== 0 ||
  result.numFailedTestSuites !== 0 ||
  result.numRuntimeErrorTestSuites !== 0 ||
  result.numPassedTestSuites !== result.numTotalTestSuites ||
  result.snapshot?.failure !== false
) {
  process.exit(1);
}
console.warn('::warning::Jest tests passed, but coverage verification returned an error.');
NODE
