#!/usr/bin/env bash
# Long-running development instance for working on the web frontend:
# API + Next.js dev server on a scratch data directory with seeded demo data.
#
#   scripts/e2e/dev-loop.sh start [sqlite|postgres|mysql]   start and seed (prints BASE)
#   scripts/e2e/dev-loop.sh restart-api                     restart the API after backend changes
#   scripts/e2e/dev-loop.sh restart-web [clean]             restart next dev (clean: drop .next/dev)
#   scripts/e2e/dev-loop.sh stop
#   scripts/e2e/dev-loop.sh env                             print BASE/TOKEN/WORK/SSH_PORT exports
#
# State lives in ${LIGHTGIT_DEV_STATE:-/tmp/lightgit-dev}; processes are always
# addressed by PID or exact command line, never by pattern-matching kills.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE="${LIGHTGIT_DEV_STATE:-/tmp/lightgit-dev}"
ENV_FILE="${STATE}/env"
API_ENV="${STATE}/api.env"
API_ARGV="node --import tsx src/main.ts "

api_pid() {
  local d
  for d in /proc/[0-9]*; do
    [[ -r "$d/cmdline" ]] || continue
    if [[ "$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)" == "${API_ARGV}" ]] && grep -qz "^LIGHTGIT_CONFIG=${WORK}/config.toml$" "$d/environ" 2>/dev/null; then
      echo "${d#/proc/}"
      return
    fi
  done
}

web_pids() {
  local d c
  for d in /proc/[0-9]*; do
    [[ -r "$d/cmdline" ]] || continue
    c="$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)"
    case "$c" in
      *"/next/dist/bin/next dev --port ${WEB_PORT} "*) echo "${d#/proc/}" ;;
      "next-server "*) grep -qz "^LIGHTGIT_API_INTERNAL_URL=${BASE}$" "$d/environ" 2>/dev/null && echo "${d#/proc/}" ;;
    esac
  done
}

stop_pids() {
  local p
  for p in "$@"; do kill "$p" 2>/dev/null || true; done
  for _ in $(seq 50); do
    local alive=0
    for p in "$@"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [[ $alive -eq 0 ]] && return 0
    sleep 0.1
  done
  for p in "$@"; do kill -9 "$p" 2>/dev/null || true; done
}

load_state() {
  [[ -s "${ENV_FILE}" ]] || { echo "no dev instance; run: $0 start"; exit 1; }
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
}

seed() {
  api POST /user/repos '{"name":"demo","description":"Demo repository for the web UI","autoInit":true,"license":"MIT","gitignore":"Node"}' >/dev/null
  g clone -q "${GIT_HTTP}/root/demo.git" "$WORK/demo"
  (
    cd "$WORK/demo" || exit 1
    mkdir -p src docs
    cat > src/index.ts <<'TS'
// Entry point
export function greet(name: string): string {
  return `Hello, ${name}!`;
}

console.log(greet('LightGit'));
TS
    printf '# Guide\n\nSee [README](../README.md).\n\n- [x] done\n- [ ] todo\n' > docs/guide.md
    printf '\n## Features\n\n| Feature | Status |\n|---|---|\n| Git over HTTP | yes |\n\n```ts\nconst x: number = 42;\n```\n\nMention @root and issue #1.\n' >> README.md
    g add . && g commit -qm "Add sources and docs" && g push -q origin main
    g checkout -qb feature/greeting
    sed -i 's/Hello/Hi/' src/index.ts && printf 'export const VERSION = "1.0";\n' > src/version.ts
    g add . && g commit -qm "Friendlier greeting and version" && g push -q origin feature/greeting
    g checkout -q main
  )
  api POST /repos/root/demo/labels '{"name":"kind/bug","color":"#d73a4a","exclusive":true}' >/dev/null
  api POST /repos/root/demo/labels '{"name":"enhancement","color":"#1d76db"}' >/dev/null
  api POST /repos/root/demo/milestones '{"title":"v1.0"}' >/dev/null
  api POST /repos/root/demo/issues '{"title":"Greeting is too formal","body":"Steps:\n- [ ] change text\n- [x] add test\n\ncc @root"}' >/dev/null
  api POST /repos/root/demo/issues/1/comments '{"body":"Agreed, see `src/index.ts`."}' >/dev/null
  api POST /repos/root/demo/pulls '{"title":"Friendlier greeting","body":"Fixes #1","head":"feature/greeting","base":"main"}' >/dev/null
  api POST /repos/root/demo/pulls/2/comments '{"path":"src/index.ts","side":"RIGHT","line":3,"body":"Nice change!"}' >/dev/null
  api POST /repos/root/demo/boards '{"title":"Roadmap","template":"basic_kanban"}' >/dev/null
  api POST /orgs '{"username":"acme","fullName":"Acme Corp","description":"Demo organization"}' >/dev/null
  api POST /orgs/acme/repos '{"name":"widgets","description":"Organization repository","autoInit":true}' >/dev/null
  e2e_user alice >/dev/null
}

case "${1:-}" in
  __run)
    # Foreground supervisor: owns the processes started by lib.sh until stopped
    cd "${ROOT}"
    # shellcheck disable=SC1091
    source scripts/e2e/lib.sh
    # shellcheck disable=SC1091
    source scripts/e2e/web-lib.sh
    E2E_KEEP=1 e2e_start "${2:-sqlite}"
    WEB_MODE=dev web_start
    seed
    {
      echo "export BASE=${BASE}"
      echo "export TOKEN=${TOKEN}"
      echo "export WORK=${WORK}"
      echo "export SSH_PORT=${SSH_PORT}"
      echo "export WEB_PORT=${WEB_PORT}"
      echo "export SUPERVISOR_PID=$$"
    } > "${ENV_FILE}"
    tr '\0' '\n' < "/proc/${E2E_PID}/environ" | grep -E '^(LIGHTGIT|PATH=|HOME=|GNUPGHOME=|GIT_)' > "${API_ENV}"
    echo READY
    # Sleep in short slices so a TERM is handled promptly
    while :; do sleep 5; done
    ;;
  start)
    mkdir -p "${STATE}"
    if [[ -s "${ENV_FILE}" ]]; then
      # shellcheck disable=SC1090
      source "${ENV_FILE}"
      if kill -0 "${SUPERVISOR_PID:-0}" 2>/dev/null; then echo "already running: ${BASE}"; exit 0; fi
      rm -f "${ENV_FILE}"
    fi
    : > "${STATE}/supervisor.log"
    setsid nohup "$0" __run "${2:-sqlite}" >> "${STATE}/supervisor.log" 2>&1 < /dev/null &
    for _ in $(seq 600); do
      grep -q '^READY$' "${STATE}/supervisor.log" && break
      kill -0 $! 2>/dev/null || { echo "dev instance failed to start:"; tail -30 "${STATE}/supervisor.log"; exit 1; }
      sleep 0.5
    done
    grep -q '^READY$' "${STATE}/supervisor.log" || { echo "timed out"; tail -30 "${STATE}/supervisor.log"; exit 1; }
    # shellcheck disable=SC1090
    source "${ENV_FILE}"
    echo "dev instance ready: ${BASE} (workdir ${WORK})"
    ;;
  restart-api)
    load_state
    pid="$(api_pid)"
    [[ -n "${pid}" ]] && stop_pids "${pid}"
    mapfile -t VARS < "${API_ENV}"
    cd "${ROOT}/apps/api"
    setsid nohup env -i "${VARS[@]}" node --import tsx src/main.ts >> "${WORK}/server.log" 2>&1 < /dev/null &
    for _ in $(seq 150); do
      curl -sf -m 2 "${BASE}/api/v1/healthz" >/dev/null 2>&1 && { echo "api up: ${BASE}"; exit 0; }
      sleep 0.2
    done
    echo "api failed to start"; tail -20 "${WORK}/server.log"; exit 1
    ;;
  restart-web)
    load_state
    mapfile -t pids < <(web_pids)
    [[ ${#pids[@]} -gt 0 ]] && stop_pids "${pids[@]}"
    cd "${ROOT}/apps/web"
    [[ "${2:-}" == "clean" ]] && rm -rf .next/dev
    LIGHTGIT_API_INTERNAL_URL="${BASE}" NEXT_TELEMETRY_DISABLED=1 LIGHTGIT_WEB_LOG_LEVEL=debug \
      setsid nohup node_modules/.bin/next dev --port "${WEB_PORT}" --hostname 127.0.0.1 > "${WORK}/web.log" 2>&1 < /dev/null &
    for _ in $(seq 240); do
      curl -sf -m 2 "http://127.0.0.1:${WEB_PORT}/favicon.svg" >/dev/null 2>&1 && { echo "web up: :${WEB_PORT}"; exit 0; }
      sleep 0.5
    done
    echo "web failed to start"; tail -20 "${WORK}/web.log" | cut -c1-300; exit 1
    ;;
  stop)
    load_state
    pid="$(api_pid)"
    mapfile -t pids < <(web_pids)
    stop_pids "${SUPERVISOR_PID}" ${pid:+"${pid}"} "${pids[@]}"
    rm -f "${ENV_FILE}" "${API_ENV}"
    echo "stopped"
    ;;
  env)
    load_state
    cat "${ENV_FILE}"
    ;;
  *)
    sed -n '2,12p' "$0"
    exit 2
    ;;
esac
