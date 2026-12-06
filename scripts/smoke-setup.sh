#!/usr/bin/env bash
# Smoke test for the first-run /setup flow against a given database type.
# Usage: scripts/smoke-setup.sh <sqlite|postgres|mysql> [host] [port] [user] [password] [dbname]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TYPE="${1:?database type required}"
HOST="${2:-127.0.0.1}"; PORT="${3:-}"; DBUSER="${4:-}"; DBPASS="${5:-}"; DBNAME="${6:-lightgit_smoke}"
WORK="$(mktemp -d)"
API_PORT="${API_PORT:-3990}"
BASE="http://127.0.0.1:${API_PORT}/api/v1"
LOG="${WORK}/api.log"
H=(-H 'content-type: application/json' -H "origin: http://localhost:${API_PORT}")

cleanup() { [[ -n "${PID:-}" ]] && kill "${PID}" 2>/dev/null || true; }
trap cleanup EXIT

echo "workdir: ${WORK}"
cd "${ROOT}/apps/api"
LIGHTGIT_CONFIG="${WORK}/config.toml" \
LIGHTGIT__STORAGE__DATA_DIR="${WORK}/data" \
LIGHTGIT__SERVER__PORT="${API_PORT}" \
LIGHTGIT__SERVER__BASE_URL="http://localhost:${API_PORT}" \
LIGHTGIT__LOG__FORMAT=json \
LIGHTGIT__LOG__FILE="${WORK}/log/lightgit.log" \
  npx tsx src/main.ts > "${LOG}" 2>&1 &
PID=$!

for _ in $(seq 1 60); do
  curl -sf "${BASE}/healthz" >/dev/null 2>&1 && break
  sleep 0.5
done

TOKEN="$(awk '/Setup token: /{for(i=1;i<=NF;i++) if($i=="token:"){t=$(i+1); gsub(/[^A-Za-z0-9].*/,"",t); print t; exit}}' "${LOG}")"
[[ -n "${TOKEN}" ]] || { echo "no setup token in log"; cat "${LOG}"; exit 1; }

if [[ "${TYPE}" == "sqlite" ]]; then
  DB="{\"type\":\"sqlite\",\"path\":\"${WORK}/data/lightgit.db\"}"
else
  DB="{\"type\":\"${TYPE}\",\"host\":\"${HOST}\",\"port\":${PORT},\"name\":\"${DBNAME}\",\"user\":\"${DBUSER}\",\"password\":\"${DBPASS}\"}"
fi

step() { echo; echo "== $1"; }
step "state";     curl -s "${BASE}/setup" | head -c 120; echo
step "test";      curl -s "${H[@]}" -d "{\"setupToken\":\"${TOKEN}\",\"database\":${DB}}" "${BASE}/setup/database/test"; echo
step "configure"; curl -s "${H[@]}" -d "{\"setupToken\":\"${TOKEN}\",\"database\":${DB}}" "${BASE}/setup/database"; echo
step "admin";     curl -s -o /dev/null -w '%{http_code}\n' -c "${WORK}/cj" "${H[@]}" \
  -d "{\"setupToken\":\"${TOKEN}\",\"admin\":{\"username\":\"root\",\"email\":\"root@example.com\",\"password\":\"Passw0rd!123\"}}" "${BASE}/setup"
step "me";        curl -s -b "${WORK}/cj" "${BASE}/auth/me" | head -c 80; echo
step "login";     curl -s -o /dev/null -w '%{http_code}\n' "${H[@]}" -d '{"username":"root","password":"Passw0rd!123"}' "${BASE}/auth/login"
step "config.toml"; sed -n '/^\[database\]/,/^$/p' "${WORK}/config.toml"
step "log file";  ls "${WORK}/log/"; wc -l "${WORK}"/log/*.log | tail -1
