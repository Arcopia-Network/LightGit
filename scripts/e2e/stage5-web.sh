#!/usr/bin/env bash
# Stage 5 end-to-end: the Next.js frontend behind the API proxy, driven by a
# real headless Chromium. Usage: scripts/e2e/stage5-web.sh [sqlite|postgres|mysql]
#
#   WEB_MODE=prod (default) serves the `next build` output; WEB_MODE=dev runs next dev.
#   SUITES="settings social" limits the run to some browser suites.
set -u
cd "$(dirname "$0")/../.."
source scripts/e2e/lib.sh
source scripts/e2e/web-lib.sh
trap e2e_cleanup EXIT
e2e_start "${1:-sqlite}"
web_start

export BASE TOKEN WORK SSH_PORT
rc=0
for suite in ${SUITES:-core settings social}; do
  section "browser suite: ${suite}"
  if node apps/web/e2e/"${suite}".mjs 2>&1 | tee "/tmp/lightgit-web-${suite}-${E2E_DB}.log" | grep -E '^  (ok|FAIL)|passed,' | tail -200; then :; fi
  if ! grep -qE '^[0-9]+ passed, 0 failed' "/tmp/lightgit-web-${suite}-${E2E_DB}.log"; then
    rc=1
    echo "FAIL ${suite} (${E2E_DB}) - see /tmp/lightgit-web-${suite}-${E2E_DB}.log"
  fi
done

if [[ $rc -eq 0 ]]; then
  echo
  echo "  ${E2E_DB}: all browser suites passed"
fi
exit $rc
