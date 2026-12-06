#!/usr/bin/env bash
# Run every stage 5 browser suite on all databases, then the setup wizard.
#   scripts/e2e/run-stage5.sh [sqlite postgres mysql]
set -u
cd "$(dirname "$0")/../.."
dbs=("${@:-sqlite postgres mysql}")
[[ $# -eq 0 ]] && dbs=(sqlite postgres mysql)
rc=0
for db in "${dbs[@]}"; do
  if WEB_MODE=prod bash scripts/e2e/stage5-web.sh "$db" > "/tmp/lightgit-web-${db}.log" 2>&1; then
    echo "PASS frontend ${db}: $(grep -oE '[0-9]+ passed, 0 failed' "/tmp/lightgit-web-${db}.log" | tr '\n' ' ')"
  else
    rc=1
    echo "FAIL frontend ${db} (log: /tmp/lightgit-web-${db}.log)"
    grep -E '^  FAIL|^ +FAIL' "/tmp/lightgit-web-${db}.log" | head -20
  fi
done
for db in "${dbs[@]}"; do
  if DB="$db" SKIP_BUILD=1 bash scripts/e2e/stage5-setup.sh prod > "/tmp/lightgit-setup-${db}.log" 2>&1; then
    echo "PASS setup wizard ${db}: $(grep -oE '[0-9]+ passed, 0 failed' "/tmp/lightgit-setup-${db}.log" | head -1)"
  else
    rc=1
    echo "FAIL setup wizard ${db} (log: /tmp/lightgit-setup-${db}.log)"
    grep -E '^  FAIL|FAIL' "/tmp/lightgit-setup-${db}.log" | head -10
  fi
done
exit $rc
