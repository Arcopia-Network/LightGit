#!/usr/bin/env bash
# Stage 5 end-to-end: the first-run wizard on an unconfigured instance.
# Starts the API without a database (setup mode), serves the built frontend and
# drives /setup with a real browser. Usage: scripts/e2e/stage5-setup.sh [prod|dev]
#   DB=sqlite (default) | postgres | mysql  selects the database the wizard configures
set -u
cd "$(dirname "$0")/../.."
ROOT="$PWD"
MODE="${1:-prod}"
WORK="$(mktemp -d /tmp/lightgit-setup-XXXXXX)"
HTTP_PORT="${E2E_HTTP_PORT:-$((20000 + RANDOM % 20000))}"
WEB_PORT="$((HTTP_PORT + 2))"
BASE="http://127.0.0.1:${HTTP_PORT}"
API="${BASE}/api/v1"
rc=0
DB="${DB:-sqlite}"
# The wizard creates the database itself (createIfMissing defaults on), so for
# postgres/mysql we only need the server up and a fresh name to avoid clashes.
if [[ "$DB" == "postgres" ]]; then
  docker start lg-pg >/dev/null 2>&1 || { echo "postgres server (lg-pg) is not available"; exit 1; }
  DB_HOST="${DB_HOST:-127.0.0.1}" DB_PORT="${DB_PORT:-15432}" DB_NAME="lg_setup_$(date +%s)_$RANDOM" DB_USER="${DB_USER:-lightgit}" DB_PASSWORD="${DB_PASSWORD:-lightgit}"
elif [[ "$DB" == "mysql" ]]; then
  docker start lg-mysql >/dev/null 2>&1 || { echo "mysql server (lg-mysql) is not available"; exit 1; }
  DB_HOST="${DB_HOST:-127.0.0.1}" DB_PORT="${DB_PORT:-13306}" DB_NAME="lg_setup_$(date +%s)_$RANDOM" DB_USER="${DB_USER:-root}" DB_PASSWORD="${DB_PASSWORD:-rootpw}"
fi
export DB DB_TYPE="$DB"
[[ "$DB" != "sqlite" ]] && export DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD || true

# Recursively kill a process and its descendants (the web server forks a child)
kill_tree() {
  local pid="$1" child
  [[ -d "/proc/${pid}" ]] || return 0
  for child in $(cat "/proc/${pid}/task/${pid}/children" 2>/dev/null); do kill_tree "${child}"; done
  kill "${pid}" 2>/dev/null || true
}

cleanup() {
  for pid in ${API_PID:-} ${WEB_PID:-}; do kill_tree "${pid}"; done
  if [[ "${E2E_KEEP:-0}" != "1" && $rc -eq 0 ]]; then rm -rf "${WORK}"; else echo "workdir kept: ${WORK}"; fi
}
trap cleanup EXIT

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  echo "building the frontend"
  ( cd apps/web && node_modules/.bin/next build > "${WORK}/build.log" 2>&1 ) || { echo "next build failed"; tail -30 "${WORK}/build.log"; exit 1; }
fi

if ss -ltn 2>/dev/null | grep -q ":${HTTP_PORT} "; then
  echo "port ${HTTP_PORT} is already in use; set E2E_HTTP_PORT"; exit 1
fi

echo "starting an unconfigured instance on ${BASE}"
(
  cd apps/api
  LIGHTGIT_CONFIG="${WORK}/config.toml" \
  LIGHTGIT__STORAGE__DATA_DIR="${WORK}/data" \
  LIGHTGIT__SERVER__PORT="${HTTP_PORT}" \
  LIGHTGIT__SERVER__HOST="127.0.0.1" \
  LIGHTGIT__SERVER__BASE_URL="${BASE}" \
  LIGHTGIT__SERVER__INTERNAL_URL="${BASE}" \
  LIGHTGIT__SERVER__WEB_UPSTREAM="http://127.0.0.1:${WEB_PORT}" \
  LIGHTGIT__SSH__PORT="$((HTTP_PORT + 1))" \
  LIGHTGIT__SSH__HOST="127.0.0.1" \
  LIGHTGIT__LOG__FORMAT=json \
  LIGHTGIT__LOG__LEVEL=debug \
  LIGHTGIT__SECURITY__RATE_LIMIT__ENABLED=false \
    exec node --import tsx src/main.ts > "${WORK}/server.log" 2>&1
) &
API_PID=$!

for _ in $(seq 1 240); do
  curl -sf "${API}/healthz" >/dev/null 2>&1 && break
  kill -0 "${API_PID}" 2>/dev/null || { echo "api exited early"; tail -30 "${WORK}/server.log"; exit 1; }
  sleep 0.5
done
curl -sf "${API}/healthz" >/dev/null || { echo "api did not start"; tail -30 "${WORK}/server.log"; exit 1; }

SETUP_TOKEN="$(awk '/Setup token: /{for(i=1;i<=NF;i++) if($i=="token:"){t=$(i+1); gsub(/[^A-Za-z0-9].*/,"",t); print t; exit}}' "${WORK}/server.log")"
[[ -n "${SETUP_TOKEN}" ]] || { echo "no setup token in the log"; tail -20 "${WORK}/server.log"; exit 1; }

CMD=(node_modules/.bin/next start --port "${WEB_PORT}" --hostname 127.0.0.1)
[[ "${MODE}" == "dev" ]] && CMD=(node_modules/.bin/next dev --port "${WEB_PORT}" --hostname 127.0.0.1)
(
  cd apps/web
  LIGHTGIT_API_INTERNAL_URL="${BASE}" NEXT_TELEMETRY_DISABLED=1 exec "${CMD[@]}" > "${WORK}/web.log" 2>&1
) &
WEB_PID=$!
for _ in $(seq 1 240); do
  curl -sf "http://127.0.0.1:${WEB_PORT}/favicon.svg" >/dev/null 2>&1 && break
  kill -0 "${WEB_PID}" 2>/dev/null || { echo "web exited early"; tail -20 "${WORK}/web.log"; exit 1; }
  sleep 0.5
done

BASE="${BASE}" SETUP_TOKEN="${SETUP_TOKEN}" WORK="${WORK}" node apps/web/e2e/setup.mjs || rc=1

# The wizard must have written a locked-down config with a database section
if grep -q '^\[database\]' "${WORK}/config.toml" 2>/dev/null; then
  echo "  ok    config.toml contains the database section"
else
  echo "  FAIL  config.toml has no [database] section"
  rc=1
fi
perm="$(stat -c '%a' "${WORK}/config.toml" 2>/dev/null)"
if [[ "${perm}" == "600" ]]; then
  echo "  ok    config.toml is not readable by other users (0600)"
else
  echo "  FAIL  config.toml permissions are ${perm}, expected 600"
  rc=1
fi
if grep -q 'setup completed' "${WORK}/server.log"; then
  echo "  ok    setup completion logged"
else
  echo "  FAIL  setup completion not logged"
  rc=1
fi

exit $rc
