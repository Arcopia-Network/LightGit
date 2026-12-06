#!/usr/bin/env bash
# One command to run LightGit with Docker.
#
#   scripts/docker-start.sh                # SQLite in a named volume
#   scripts/docker-start.sh postgres       # PostgreSQL sidecar
#   scripts/docker-start.sh mysql          # MySQL sidecar
#   scripts/docker-start.sh postgres runner
#
# Builds the images, starts the services and prints the setup URL with the
# one-time setup token.
set -euo pipefail
cd "$(dirname "$0")/.."

profiles=("$@")
compose=(docker compose)
for p in "${profiles[@]}"; do compose+=(--profile "$p"); done

command -v docker >/dev/null || { echo "docker is required"; exit 1; }
docker compose version >/dev/null || { echo "docker compose v2 is required"; exit 1; }

echo "building images"
"${compose[@]}" build

echo "starting services"
"${compose[@]}" up -d

http_port="${LIGHTGIT_HTTP_PORT:-3000}"
base="http://localhost:${http_port}"
printf 'waiting for %s' "$base"
for _ in $(seq 1 120); do
  if curl -sf "$base/api/v1/healthz" >/dev/null 2>&1; then break; fi
  printf '.'
  sleep 1
done
echo

# Ask the instance whether setup is still pending; the token in the log is
# regenerated on every start, so only the most recent one is valid.
required="$(curl -sf "$base/api/v1/setup" 2>/dev/null | grep -o '"required":[a-z]*' | cut -d: -f2 || true)"
token=""
if [[ "${required}" == "true" ]]; then
  token="$("${compose[@]}" logs api 2>/dev/null | grep -o 'Setup token: [A-Za-z0-9]\+' | tail -1 | awk '{print $3}')"
fi
if [[ "${required}" == "true" ]]; then
  echo
  echo "  Open ${base}/setup"
  echo "  Setup token: ${token:-<see: docker compose logs api | grep 'Setup token'>}"
else
  echo
  echo "  Open ${base} (the instance is already configured)"
fi
echo "  SSH: ssh://git@localhost:${LIGHTGIT_SSH_PORT:-2222}/<owner>/<repo>.git"
