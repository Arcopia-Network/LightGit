#!/usr/bin/env bash
# Run every stage 4 suite against all databases: scripts/e2e/run-stage4.sh [sqlite postgres mysql]
set -u
cd "$(dirname "$0")/../.."
dbs=("${@:-sqlite postgres mysql}")
[[ $# -eq 0 ]] && dbs=(sqlite postgres mysql)
rc=0
for db in "${dbs[@]}"; do
  for suite in stage4-collab stage4-devops stage4-social; do
    if bash "scripts/e2e/${suite}.sh" "$db" > "/tmp/lightgit-${suite}-${db}.log" 2>&1; then
      echo "PASS ${suite} ${db}: $(grep -o '[0-9]* passed' "/tmp/lightgit-${suite}-${db}.log" | tail -1)"
    else
      rc=1
      echo "FAIL ${suite} ${db} (log: /tmp/lightgit-${suite}-${db}.log)"
      grep -A2 'FAIL' "/tmp/lightgit-${suite}-${db}.log" | head -30
    fi
  done
done
exit $rc
