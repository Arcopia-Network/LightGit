#!/usr/bin/env bash
# Helpers for browser end-to-end tests: start the Next.js frontend behind the
# API's reverse proxy. Source after lib.sh; call web_start after e2e_start.
#
#   WEB_MODE=prod (default) uses `next build` output (next start), WEB_MODE=dev uses next dev.
web_start() {
  local mode="${WEB_MODE:-prod}"
  local cmd=(node_modules/.bin/next start --port "${WEB_PORT}" --hostname 127.0.0.1)
  [[ "$mode" == "dev" ]] && cmd=(node_modules/.bin/next dev --port "${WEB_PORT}" --hostname 127.0.0.1)
  # Own process group: `next start` forks a server child that must die with us
  (
    cd "${E2E_ROOT}/apps/web"
    LIGHTGIT_API_INTERNAL_URL="${BASE}" NEXT_TELEMETRY_DISABLED=1 LIGHTGIT_WEB_LOG_LEVEL=debug \
      setsid "${cmd[@]}" > "${WORK}/web.log" 2>&1
  ) &
  WEB_PID=$!
  E2E_EXTRA_PIDS="${E2E_EXTRA_PIDS:-} ${WEB_PID}"
  for _ in $(seq 1 240); do
    curl -sf "http://127.0.0.1:${WEB_PORT}/favicon.svg" >/dev/null 2>&1 && break
    kill -0 "${WEB_PID}" 2>/dev/null || { echo "web server exited early"; tail -30 "${WORK}/web.log"; exit 1; }
    sleep 0.5
  done
  echo "web frontend (${mode}) on :${WEB_PORT}"
}
