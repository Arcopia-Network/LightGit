#!/usr/bin/env bash
# Stage 6 end-to-end: build the images, start them with docker compose and run
# the delivery contract checks against the running deployment.
#
#   scripts/e2e/stage6-docker.sh            # build + run + verify + tear down
#   E2E_KEEP=1 scripts/e2e/stage6-docker.sh # keep the stack running afterwards
#   SKIP_BUILD=1 ...                        # reuse the images already built
#   DB=postgres|mysql                       # use a database sidecar
set -uo pipefail
cd "$(dirname "$0")/../.."

export LIGHTGIT_HTTP_PORT="${LIGHTGIT_HTTP_PORT:-3000}"
export LIGHTGIT_SSH_PORT="${LIGHTGIT_SSH_PORT:-2222}"
# The webhook receiver runs on the host; allow its hostname through the SSRF guard
export LIGHTGIT_WEBHOOK_ALLOWED_HOSTS="${LIGHTGIT_WEBHOOK_ALLOWED_HOSTS:-host.docker.internal}"
BASE="http://localhost:${LIGHTGIT_HTTP_PORT}"
DB="${DB:-sqlite}"
profiles=()
case "$DB" in
  sqlite) ;;
  postgres) profiles+=(--profile postgres); DB_HOST=postgres; DB_PORT=5432 ;;
  mysql) profiles+=(--profile mysql); DB_HOST=mysql; DB_PORT=3306 ;;
  *) echo "unknown DB: $DB"; exit 2 ;;
esac

WORK="$(mktemp -d /tmp/lightgit-docker-XXXXXX)"
rc=0
cleanup() {
  if [[ "${E2E_KEEP:-0}" == "1" ]]; then
    echo "stack kept running (docker compose --profile ${DB} down -v to remove)"
  else
    docker compose "${profiles[@]}" down -v >/dev/null 2>&1 || true
    rm -rf "${WORK}"
  fi
}
trap cleanup EXIT

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  echo "building images"
  DOCKER_BUILDKIT=0 docker compose "${profiles[@]}" build || { echo "build failed"; exit 1; }
fi

echo "starting the stack (${DB})"
docker compose "${profiles[@]}" down -v >/dev/null 2>&1 || true
if [[ "$DB" != "sqlite" ]]; then
  # The database must be ready before the wizard can connect to it
  docker compose "${profiles[@]}" up -d "$DB" || { echo "cannot start $DB"; exit 1; }
  printf 'waiting for %s' "$DB"
  ready=0
  for _ in $(seq 1 240); do
    cid="$(docker compose "${profiles[@]}" ps -q "$DB" 2>/dev/null | head -1)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null)"
      [[ "$status" == "healthy" ]] && { ready=1; break; }
    fi
    printf '.'; sleep 1
  done
  echo
  [[ $ready -eq 1 ]] || { echo "$DB did not become healthy"; docker compose "${profiles[@]}" logs --tail 40 "$DB"; exit 1; }
fi
if ! docker compose "${profiles[@]}" up -d; then
  echo "compose up failed"; docker compose "${profiles[@]}" logs api | tail -30; exit 1
fi

printf 'waiting for %s' "$BASE"
ready=0
for _ in $(seq 1 180); do
  if curl -sf "$BASE/api/v1/healthz" >/dev/null 2>&1; then ready=1; break; fi
  printf '.'
  sleep 1
done
echo
if [[ $ready -ne 1 ]]; then
  echo "the instance did not become healthy"
  docker compose "${profiles[@]}" logs --tail 60 api
  exit 1
fi

# The token is printed in the startup log ("Setup token: <value>"). A new one is
# generated on every start of an unconfigured instance, so the last one counts.
TOKEN_LINE="$(docker compose "${profiles[@]}" logs api 2>/dev/null | grep -o 'Setup token: [A-Za-z0-9]\+' | tail -1 | awk '{print $3}')"
echo "setup token: ${TOKEN_LINE:-<none: already configured>}"

BASE="$BASE" SSH_PORT="$LIGHTGIT_SSH_PORT" WORK="$WORK" SETUP_TOKEN="$TOKEN_LINE" \
  DB_TYPE="$DB" DB_HOST="${DB_HOST:-}" DB_PORT="${DB_PORT:-}" DB_PASSWORD="${LIGHTGIT_DB_PASSWORD:-lightgit}" \
  HOOK_HOST="${HOOK_HOST:-host.docker.internal}" \
  node scripts/e2e/docker-check.mjs || rc=1

echo
if [[ $rc -eq 0 ]]; then
  echo "  stage 6 contract: all checks passed (${DB})"
else
  echo "  stage 6 contract: FAILED (${DB})"
  docker compose "${profiles[@]}" logs --tail 40 api
fi
exit $rc
