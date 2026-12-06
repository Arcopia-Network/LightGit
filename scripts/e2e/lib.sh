#!/usr/bin/env bash
# Shared helpers for the end-to-end scripts.
#
#   source scripts/e2e/lib.sh
#   e2e_start <sqlite|postgres|mysql>   start an isolated server, run /setup, export tokens
#
# Database connection for postgres/mysql comes from E2E_PG_URL / E2E_MYSQL_URL
# pieces (defaults match the docker commands in docs/testing.md).
set -euo pipefail

E2E_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Optional extra tools directory (e.g. a downloaded git-lfs binary)
[[ -d "${E2E_TOOLS:-$HOME/.local/share/lightgit-tools}" ]] && export PATH="${E2E_TOOLS:-$HOME/.local/share/lightgit-tools}:$PATH"
PASS=0
FAIL=0
FAILED_NAMES=()

c_green() { printf '\033[32m%s\033[0m' "$1"; }
c_red() { printf '\033[31m%s\033[0m' "$1"; }

ok() { PASS=$((PASS + 1)); echo "  $(c_green PASS) $1"; }
ko() { FAIL=$((FAIL + 1)); FAILED_NAMES+=("$1"); echo "  $(c_red FAIL) $1"; [[ -n "${2:-}" ]] && echo "       $2" | head -c 600 && echo; return 0; }

# check "<name>" <command...>   passes when the command succeeds
check() {
  local name="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then ok "$name"; else ko "$name" "$out"; fi
}
# check_fail "<name>" "<expected substring>" <command...>   passes when the command fails with that output
check_fail() {
  local name="$1" expect="$2"; shift 2
  local out
  if out="$("$@" 2>&1)"; then ko "$name" "expected failure, got success: $out"; return 0; fi
  # Keep the reason of every expected failure for review
  printf '## %s\n%s\n\n' "$name" "$out" >> "${WORK}/negatives.log"
  if [[ -z "$expect" ]]; then ok "$name"
  elif [[ "$out" == *"$expect"* ]]; then ok "$name"
  else ko "$name" "expected output containing '$expect', got: $out"; fi
}
# check_eq "<name>" "<expected>" "<actual>"
check_eq() {
  if [[ "$2" == "$3" ]]; then ok "$1"; else ko "$1" "expected '$2', got '$3'"; fi
}
check_contains() {
  if [[ "$3" == *"$2"* ]]; then ok "$1"; else ko "$1" "expected to contain '$2', got '${3:0:300}'"; fi
}
section() { echo; echo "== $1"; }

summary() {
  echo
  echo "------------------------------------------------------------"
  echo "  ${E2E_DB:-?}: $(c_green "$PASS passed"), $([[ $FAIL -gt 0 ]] && c_red "$FAIL failed" || echo "0 failed")"
  for n in "${FAILED_NAMES[@]:-}"; do [[ -n "$n" ]] && echo "    - $n"; done
  echo "------------------------------------------------------------"
  [[ $FAIL -eq 0 ]]
}

json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {'d': d}))" "$1"; }

# api <METHOD> <path> [json-body]   as the admin user (PAT)
api() {
  local method="$1" path="$2" body="${3:-}"
  if [[ -n "$body" ]]; then
    curl -sS -X "$method" -H "authorization: Bearer ${TOKEN}" -H 'content-type: application/json' -d "$body" "${API}${path}"
  else
    curl -sS -X "$method" -H "authorization: Bearer ${TOKEN}" "${API}${path}"
  fi
}
# api_as <token> <METHOD> <path> [json-body]
api_as() {
  local tok="$1" method="$2" path="$3" body="${4:-}"
  if [[ -n "$body" ]]; then
    curl -sS -X "$method" -H "authorization: Bearer ${tok}" -H 'content-type: application/json' -d "$body" "${API}${path}"
  else
    curl -sS -X "$method" -H "authorization: Bearer ${tok}" "${API}${path}"
  fi
}
api_status_as() {
  local tok="$1" method="$2" path="$3" body="${4:-}"
  if [[ -n "$body" ]]; then
    curl -sS -o /dev/null -w '%{http_code}' -X "$method" -H "authorization: Bearer ${tok}" -H 'content-type: application/json' -d "$body" "${API}${path}"
  else
    curl -sS -o /dev/null -w '%{http_code}' -X "$method" -H "authorization: Bearer ${tok}" "${API}${path}"
  fi
}

api_status() {
  local method="$1" path="$2" body="${3:-}"
  if [[ -n "$body" ]]; then
    curl -sS -o /dev/null -w '%{http_code}' -X "$method" -H "authorization: Bearer ${TOKEN}" -H 'content-type: application/json' -d "$body" "${API}${path}"
  else
    curl -sS -o /dev/null -w '%{http_code}' -X "$method" -H "authorization: Bearer ${TOKEN}" "${API}${path}"
  fi
}

# Recursively kill a process and its descendants (the web server forks a child)
kill_tree() {
  local pid="$1" child
  [[ -d "/proc/${pid}" ]] || return 0
  for child in $(cat "/proc/${pid}/task/${pid}/children" 2>/dev/null); do kill_tree "${child}"; done
  kill "${pid}" 2>/dev/null || true
}

e2e_cleanup() {
  # Stop the per-test gpg-agent (spawned by gpg with the test GNUPGHOME)
  [[ -d "${WORK:-}/w/gnupg" ]] && GNUPGHOME="${WORK}/w/gnupg" gpgconf --kill all 2>/dev/null || true
  [[ -n "${E2E_PID:-}" ]] && kill_tree "${E2E_PID}"
  # Extra servers (the frontend) start their own children as well
  for pid in ${E2E_EXTRA_PIDS:-}; do kill_tree "${pid}"; done
  if [[ "${E2E_KEEP:-0}" != "1" && -n "${WORK:-}" && $FAIL -eq 0 ]]; then rm -rf "${WORK}"; else echo "workdir kept: ${WORK:-}"; fi
}

# Git client isolated from the developer's global configuration
# (no global config, no credential prompts or desktop askpass dialogs)
g() { GIT_CONFIG_GLOBAL="${WORK}/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false SSH_ASKPASS=/bin/false SSH_ASKPASS_REQUIRE=never GCM_INTERACTIVE=never git "$@"; }

e2e_start() {
  E2E_DB="${1:-sqlite}"
  WORK="$(mktemp -d /tmp/lightgit-e2e-XXXXXX)"
  HTTP_PORT="${E2E_HTTP_PORT:-$((20000 + RANDOM % 20000))}"
  SSH_PORT="${E2E_SSH_PORT:-$((HTTP_PORT + 1))}"
  # Frontend port (used by web-lib.sh); the API proxies non-API requests there
  WEB_PORT="${WEB_PORT:-$((HTTP_PORT + 2))}"
  export WEB_PORT
  BASE="http://127.0.0.1:${HTTP_PORT}"
  API="${BASE}/api/v1"
  export WORK BASE API HTTP_PORT SSH_PORT E2E_DB
  trap e2e_cleanup EXIT

  cat > "${WORK}/gitconfig" <<EOF
[user]
  name = E2E Tester
  email = root@example.com
[init]
  defaultBranch = main
[protocol]
  version = 2
[advice]
  detachedHead = false
[credential]
  helper =
[filter "lfs"]
  clean = git-lfs clean -- %f
  smudge = git-lfs smudge -- %f
  process = git-lfs filter-process
  required = true
EOF

  local dbname="lg_e2e_$(date +%s)_$RANDOM"
  local db
  case "${E2E_DB}" in
    sqlite)   db="{\"type\":\"sqlite\",\"path\":\"${WORK}/data/lightgit.db\"}" ;;
    postgres) db="{\"type\":\"postgres\",\"host\":\"${E2E_PG_HOST:-127.0.0.1}\",\"port\":${E2E_PG_PORT:-15432},\"name\":\"${dbname}\",\"user\":\"${E2E_PG_USER:-lightgit}\",\"password\":\"${E2E_PG_PASS:-lightgit}\"}" ;;
    mysql)    db="{\"type\":\"mysql\",\"host\":\"${E2E_MYSQL_HOST:-127.0.0.1}\",\"port\":${E2E_MYSQL_PORT:-13306},\"name\":\"${dbname}\",\"user\":\"${E2E_MYSQL_USER:-root}\",\"password\":\"${E2E_MYSQL_PASS:-rootpw}\"}" ;;
    *) echo "unknown database: ${E2E_DB}"; exit 2 ;;
  esac

  echo "starting LightGit (${E2E_DB}) on ${BASE}, ssh :${SSH_PORT}, workdir ${WORK}"
  (
    cd "${E2E_ROOT}/apps/api"
    LIGHTGIT_CONFIG="${WORK}/config.toml" \
    LIGHTGIT__STORAGE__DATA_DIR="${WORK}/data" \
    LIGHTGIT__STORAGE__REPO_ROOT="${WORK}/data/repos" \
    LIGHTGIT__STORAGE__WIKI_ROOT="${WORK}/data/wikis" \
    LIGHTGIT__STORAGE__ATTACHMENT_DIR="${WORK}/data/attachments" \
    LIGHTGIT__STORAGE__PACKAGE_DIR="${WORK}/data/packages" \
    LIGHTGIT__STORAGE__AVATAR_DIR="${WORK}/data/avatars" \
    LIGHTGIT__STORAGE__TEMP_DIR="${WORK}/data/tmp" \
    LIGHTGIT__LFS__PATH="${WORK}/data/lfs" \
    LIGHTGIT__SSH__HOST_KEY_DIR="${WORK}/data/ssh" \
    LIGHTGIT__ACTIONS__LOG_DIR="${WORK}/data/actions/logs" \
    LIGHTGIT__ACTIONS__ARTIFACT_DIR="${WORK}/data/actions/artifacts" \
    LIGHTGIT__SERVER__PORT="${HTTP_PORT}" \
    LIGHTGIT__SERVER__HOST="127.0.0.1" \
    LIGHTGIT__SERVER__BASE_URL="${BASE}" \
    LIGHTGIT__SERVER__INTERNAL_URL="${BASE}" \
    LIGHTGIT__SSH__PORT="${SSH_PORT}" \
    LIGHTGIT__SSH__PUBLIC_PORT="${SSH_PORT}" \
    LIGHTGIT__SSH__HOST="127.0.0.1" \
    LIGHTGIT__SSH__DOMAIN="127.0.0.1" \
    LIGHTGIT__LOG__FORMAT=json \
    LIGHTGIT__LOG__LEVEL="${E2E_LOG_LEVEL:-debug}" \
    LIGHTGIT__LOG__LOG_GIT_COMMANDS=true \
    LIGHTGIT__SECURITY__RATE_LIMIT__ENABLED=false \
    LIGHTGIT__WEBHOOK__ALLOWED_HOSTS="127.0.0.1" \
    LIGHTGIT__SERVER__WEB_UPSTREAM="http://127.0.0.1:${WEB_PORT:-3001}" \
      exec env ${E2E_EXTRA_ENV:-} node --import tsx src/main.ts > "${WORK}/server.log" 2>&1
  ) &
  E2E_PID=$!

  local i
  for i in $(seq 1 120); do
    curl -sf "${API}/healthz" >/dev/null 2>&1 && break
    kill -0 "${E2E_PID}" 2>/dev/null || { echo "server exited early"; tail -30 "${WORK}/server.log"; exit 1; }
    sleep 0.5
  done
  curl -sf "${API}/healthz" >/dev/null || { echo "server did not start"; tail -30 "${WORK}/server.log"; exit 1; }

  local setup_token
  setup_token="$(awk '/Setup token: /{for(i=1;i<=NF;i++) if($i=="token:"){t=$(i+1); gsub(/[^A-Za-z0-9].*/,"",t); print t; exit}}' "${WORK}/server.log")"
  local H=(-H 'content-type: application/json' -H "origin: ${BASE}")
  curl -sS "${H[@]}" -d "{\"setupToken\":\"${setup_token}\",\"database\":${db}}" "${API}/setup/database" > "${WORK}/setup-db.json"
  grep -q '"phase":"admin"' "${WORK}/setup-db.json" || { echo "database setup failed:"; cat "${WORK}/setup-db.json"; exit 1; }
  curl -sS -c "${WORK}/cookies" "${H[@]}" \
    -d "{\"setupToken\":\"${setup_token}\",\"admin\":{\"username\":\"root\",\"email\":\"root@example.com\",\"password\":\"Passw0rd!123\"}}" \
    "${API}/setup" > "${WORK}/setup-admin.json"
  grep -q '"username":"root"' "${WORK}/setup-admin.json" || { echo "admin setup failed:"; cat "${WORK}/setup-admin.json"; exit 1; }

  TOKEN="$(curl -sS -b "${WORK}/cookies" "${H[@]}" \
    -d '{"name":"e2e","scopes":["repo:read","repo:write","repo:admin","user:read","user:write","org:admin","issue:write","pull:write","package:write","actions:write","admin:site"]}' \
    "${API}/user/tokens" | json "d['token']")"
  export TOKEN
  GIT_HTTP="http://root:${TOKEN}@127.0.0.1:${HTTP_PORT}"
  export GIT_HTTP
  echo "ready (pid ${E2E_PID})"
}

# Create a second user and print a PAT for them: e2e_user <name>
e2e_user() {
  local name="$1"
  api POST /admin/users "{\"username\":\"${name}\",\"email\":\"${name}@example.com\",\"password\":\"Passw0rd!123\",\"mustChangePwd\":false}" >/dev/null
  local jar="${WORK}/cookies-${name}"
  curl -sS -c "${jar}" -H 'content-type: application/json' -H "origin: ${BASE}" -d "{\"username\":\"${name}\",\"password\":\"Passw0rd!123\"}" "${API}/auth/login" >/dev/null
  curl -sS -b "${jar}" -H 'content-type: application/json' -H "origin: ${BASE}" \
    -d '{"name":"e2e","scopes":["repo:read","repo:write","repo:admin","user:read","user:write","issue:write","pull:write","package:write"]}' \
    "${API}/user/tokens" | json "d['token']"
}

# SSH wrapper using a given private key: export GIT_SSH_COMMAND="$(ssh_cmd <keyfile>)"
ssh_cmd() {
  echo "ssh -i $1 -p ${SSH_PORT} -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
}
