#!/usr/bin/env bash
set -u

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

CHECK_NAMES=()
CHECK_STATUS=()
CHECK_NOTE=()
REQUIRED_FAIL=0
OPTIONAL_SKIP=0

trim() {
  local input="$1"
  # shellcheck disable=SC2001
  echo "$(echo "$input" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
}

run_check() {
  local name="$1"
  local hint="${2:-}"
  shift 2
  local cmd=("$@")

  echo "[release:ready] $name"
  local output
  output="$("${cmd[@]}" 2>&1)"
  local exit_code=$?

  local status="PASS"
  local note="${hint:-ok}"

  if [[ $exit_code -ne 0 ]]; then
    status="FAIL"
    note="$(trim "$(echo "$output" | tail -n1)")"
    REQUIRED_FAIL=1
  fi

  CHECK_NAMES+=("$name")
  CHECK_STATUS+=("$status")
  CHECK_NOTE+=("$note")

  if [[ "$status" == "FAIL" ]]; then
    echo "[release:ready] FAIL: $name"
    echo "$(echo "$output" | tail -n20)"
  else
    echo "[release:ready] PASS: $name"
    if [[ "$name" == "Tests" || "$name" == "verify:release" ]]; then
      echo "$output" | grep -E '^(Test Suites:|Tests:|Snapshots:|Time:|\[verify:release\] (SKIPPED_CHECKS|OK_))' || true
    fi
  fi
}

version_check() {
  node - <<'NODE'
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const engines = pkg.engines || {};
const nodeReq = engines.node || '';
const npmReq = engines.npm || '';
const nodeVersion = process.version.replace(/^v/, '');
const npmVersion = (process.env.npm_config_user_agent || '').match(/npm\/(\d+\.\d+\.\d+)/)?.[1] || '';

function parse(v){ return v.split('.').map((n)=>parseInt(n,10)); }
function gte(a,b){
  const pa=parse(a), pb=parse(b);
  for(let i=0;i<3;i++){ const av=pa[i]||0, bv=pb[i]||0; if(av>bv) return true; if(av<bv) return false; }
  return true;
}
function minFromRange(range){
  const m=(range||'').match(/(\d+\.\d+\.\d+|\d+\.\d+|\d+)/);
  if(!m) return null;
  const parts=m[1].split('.');
  while(parts.length<3) parts.push('0');
  return parts.join('.');
}

if (nodeReq) {
  const min = minFromRange(nodeReq);
  if (min && !gte(nodeVersion, min)) {
    console.error(`Node version too low: ${nodeVersion} < ${min}`);
    process.exit(1);
  }
}
if (npmReq) {
  if (!npmVersion) {
    console.error('Could not detect npm version');
    process.exit(1);
  }
  const min = minFromRange(npmReq);
  if (min && !gte(npmVersion, min)) {
    console.error(`npm version too low: ${npmVersion} < ${min}`);
    process.exit(1);
  }
}
console.log('Engine versions satisfy package.json constraints');
NODE
}

lockfile_check() {
  npm ci --dry-run --ignore-scripts >/dev/null
}

run_check "Node/npm version" "package.json engines" version_check
run_check "npm lockfile consistency" "npm ci --dry-run" lockfile_check
run_check "Lint" "npm run lint:ci" npm run -s lint:ci
run_check "Tests" "npm run test:silent" npm run -s test:silent
run_check "verify:release" "TypeScript, Workflows, Supabase und konfigurierte Live-Checks" npm run -s verify:release

if [[ -z "${EDGE_BASE_URL:-}" || -z "${EDGE_OPERATOR_JWT:-}" ]]; then
  CHECK_NAMES+=("Optionale Live-Checks")
  CHECK_STATUS+=("SKIP")
  CHECK_NOTE+=("ENV fehlt: EDGE_BASE_URL und/oder EDGE_OPERATOR_JWT (Werte werden nicht geloggt)")
  OPTIONAL_SKIP=1
  echo "[release:ready] SKIP: Optionale Live-Checks (ENV fehlt)"
fi

echo
echo "Check | Status | Hinweis"
echo "--- | --- | ---"
for i in "${!CHECK_NAMES[@]}"; do
  echo "${CHECK_NAMES[$i]} | ${CHECK_STATUS[$i]} | ${CHECK_NOTE[$i]}"
done

echo
if [[ "$REQUIRED_FAIL" -eq 1 ]]; then
  echo "🔴 ROT: Mindestens ein Pflichtcheck ist fehlgeschlagen."
  exit 1
fi

if [[ "$OPTIONAL_SKIP" -eq 1 ]]; then
  echo "🟡 GELB: Pflichtchecks bestanden, optionale Live-Checks wurden wegen fehlender ENV nicht gestartet."
  exit 0
fi

echo "🟢 GRÜN: Alle Pflichtchecks bestanden."
exit 0
