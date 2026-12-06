#!/usr/bin/env bash
# Stage 4c end-to-end test: activity feeds, contribution heatmap, global and
# code search (incremental index, permissions), admin cron / queues / tasks.
#
# Usage: scripts/e2e/stage4-social.sh <sqlite|postgres|mysql>
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
e2e_start "${1:-sqlite}"
W="${WORK}/w"; mkdir -p "$W"
wait_for() { local t="$1"; shift; for _ in $(seq 1 $((t * 4))); do "$@" >/dev/null 2>&1 && return 0; sleep 0.25; done; return 1; }
code_total() { api GET "/search?type=code&q=$1${2:-}" >/dev/null; curl -s -D - -o /dev/null -H "authorization: Bearer ${TOKEN}" "${API}/search?type=code&q=$1${2:-}" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-total-count"{print $2}'; }

# ---------------------------------------------------------------------------
section "Setup: users, repositories, follows"
ALICE="$(e2e_user alice)"
BOB="$(e2e_user bob)"
api POST /user/repos '{"name":"searchme","description":"Searchable Quantum toolkit","autoInit":true}' >/dev/null
api POST /user/repos '{"name":"secret-stuff","visibility":"private","autoInit":true}' >/dev/null
api_as "$ALICE" POST /user/repos '{"name":"alice-lib","autoInit":true}' >/dev/null
check_eq "bob follows root" "200" "$(api_status_as "$BOB" PUT /users/root/follow)"
g clone -q "${GIT_HTTP}/root/searchme.git" "$W/searchme"
cd "$W/searchme"
mkdir -p src vendor node_modules/x
cat > src/engine.ts <<'TS'
export function computeFluxCapacitor(power: number): number {
  // The FluxCapacitor needs 1.21 gigawatts
  return power * 1.21;
}
TS
printf 'def flux_helper():\n    return "FLUX in python"\n' > src/helper.py
echo 'fluxCapacitorVendored()' > vendor/lib.js
echo 'fluxCapacitorDependency()' > node_modules/x/index.js
head -c 2048 /dev/urandom > src/blob.bin
printf 'binary\0fluxCapacitor\0data' > src/zero.dat
g add -f . && g commit -qm "Add engine" && g push -q origin main
cd "$W"
g clone -q "${GIT_HTTP}/root/secret-stuff.git" "$W/secret"
cd "$W/secret" && echo 'const fluxCapacitorSecret = 1;' > secret.js && g add . && g commit -qm secret && g push -q origin main
cd "$W"

# ---------------------------------------------------------------------------
section "Code search"
check "code index built after push" wait_for 30 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/searchme/search/status | grep -q '\"status\":\"success\"'"
STATUS="$(api GET /repos/root/searchme/search/status)"
check_eq "indexed commit is the head" "$(git -C "$W/searchme" rev-parse HEAD)" "$(echo "$STATUS" | json "d['indexedSha']")"
check_eq "vendored, node_modules and binary files are skipped" "src/engine.ts,src/helper.py" "$(api GET '/repos/root/searchme/search?q=flux&limit=50' | json "','.join(sorted(h['path'] for h in d['data']))")"
R="$(api GET '/repos/root/searchme/search?q=fluxcapacitor')"
check_eq "case-insensitive repo code search" "src/engine.ts" "$(echo "$R" | json "','.join(h['path'] for h in d['data'])")"
check_eq "match line numbers (code line + comment line)" "1,2" "$(echo "$R" | json "','.join(str(m['line']) for m in d['data'][0]['matches'])")"
check_eq "language detected" "typescript" "$(echo "$R" | json "d['data'][0]['language']")"
check_eq "global code search as root (private repo included)" "2" "$(code_total fluxCapacitor)"
check_eq "anonymous cannot see private code" "1" "$(curl -s -D - -o /dev/null "${API}/search?type=code&q=fluxCapacitor" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-total-count"{print $2}')"
check_eq "other users cannot see private code" "src/engine.ts" "$(api_as "$ALICE" GET '/search?type=code&q=fluxCapacitor' | json "','.join(h['path'] for h in d['data'])")"
check_eq "language filter" "src/helper.py" "$(api GET '/search?type=code&q=flux&language=python' | json "','.join(h['path'] for h in d['data'])")"
check_eq "owner filter" "0" "$(api GET '/search?type=code&q=flux&owner=alice' | json "len(d['data'])")"
check_eq "too-short query rejected" "422" "$(api_status GET '/search?type=code&q=f')"
check_eq "private repo code search hidden from others" "404" "$(api_status_as "$ALICE" GET '/repos/root/secret-stuff/search?q=flux')"

cd "$W/searchme"
g rm -q src/helper.py
sed -i 's/computeFluxCapacitor/computeTimeCircuit/' src/engine.ts
printf 'export const deLorean = "88 mph";\n' > src/car.ts
g add . && g commit -qm "Rework" && g push -q origin main
HEAD2="$(g rev-parse HEAD)"
check "incremental index catches up" wait_for 30 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/searchme/search/status | grep -q '${HEAD2}'"
check_eq "new file searchable" "src/car.ts" "$(api GET '/repos/root/searchme/search?q=deLorean' | json "','.join(h['path'] for h in d['data'])")"
check_eq "deleted file removed from index" "0" "$(api GET '/repos/root/searchme/search?q=flux_helper' | json "len(d['data'])")"
check_eq "renamed symbol updated" "src/engine.ts" "$(api GET '/repos/root/searchme/search?q=computeTimeCircuit' | json "','.join(h['path'] for h in d['data'])")"
check_eq "old symbol gone" "0" "$(api GET '/repos/root/searchme/search?q=computeFluxCapacitor' | json "len(d['data'])")"
g push -q origin main:refs/heads/side 2>/dev/null; g checkout -qb side; echo 'sideBranchOnlyToken' > side.txt; g add . && g commit -qm side && g push -q origin side
sleep 1
check_eq "non-default branches are not indexed" "0" "$(api GET '/repos/root/searchme/search?q=sideBranchOnlyToken' | json "len(d['data'])")"
g checkout -q main
check "log: incremental index logged" grep -q '"module":"search".*(incremental)' "${WORK}/server.log"
check_eq "full rebuild by repo admin" "success" "$(api POST /repos/root/searchme/search/reindex | json "d['status']")"
check_eq "rebuild forbidden for non-admins" "403" "$(api_status_as "$ALICE" POST /repos/root/searchme/search/reindex)"

# ---------------------------------------------------------------------------
section "Global search: repositories, issues, users"
check_eq "repository search by description (case-insensitive)" "root/searchme" "$(api GET '/search?type=repositories&q=quantum' | json "','.join(r['fullName'] for r in d['data'])")"
check_eq "private repos hidden from anonymous search" "0" "$(curl -s "${API}/search?type=repositories&q=secret" | json "len(d['data'])")"
check_eq "private repos visible to owner" "root/secret-stuff" "$(api GET '/search?type=repositories&q=secret' | json "','.join(r['fullName'] for r in d['data'])")"
api POST /repos/root/searchme/issues '{"title":"Hoverboard does not hover","body":"Needs Mr. Fusion"}' >/dev/null
api POST /repos/root/secret-stuff/issues '{"title":"Hoverboard secret plan"}' >/dev/null
check_eq "issue search with permissions (anonymous)" "1" "$(curl -s "${API}/search?type=issues&q=hoverboard" | json "len(d['data'])")"
check_eq "issue search by body" "Hoverboard does not hover" "$(api GET '/search?type=issues&q=mr.%20fusion' | json "d['data'][0]['title']")"
check_eq "issue search as owner sees both" "2" "$(api GET '/search?type=issues&q=hoverboard' | json "len(d['data'])")"
check_eq "pull search is separate" "0" "$(api GET '/search?type=pulls&q=hoverboard' | json "len(d['data'])")"
check_eq "user search" "alice" "$(api GET '/search?type=users&q=ALI' | json "','.join(u['username'] for u in d['data'])")"

# ---------------------------------------------------------------------------
section "Activity feeds and heatmap"
api PUT /repos/alice/alice-lib/star >/dev/null
FEED="$(api_as "$BOB" GET /user/feed)"
check_contains "bob's feed shows root's push (followed user)" "push" "$(echo "$FEED" | json "','.join(sorted(set(a['kind'] for a in d['data'])))")"
check_contains "bob's feed shows root's star" "star" "$(echo "$FEED" | json "','.join(sorted(set(a['kind'] for a in d['data'])))")"
check_eq "private activity hidden from followers" "0" "$(echo "$FEED" | json "len([a for a in d['data'] if a['repo'] and a['repo']['name']=='secret-stuff'])")"
check_contains "push activity lists commits" "Rework" "$(api GET '/users/root/activity?kind=push&limit=100' | json "' '.join(c['title'] for a in d['data'] for c in a['payload'].get('commits', []))")"
check_eq "repository activity" "True" "$(api GET /repos/root/searchme/activity | json "len(d['data']) >= 3")"
check_eq "anonymous user activity excludes private repos" "0" "$(curl -s "${API}/users/root/activity" | json "len([a for a in d['data'] if a['isPrivate']])")"
HM="$(api GET /users/root/heatmap)"
TODAY="$(date -u +%F)"
check_eq "heatmap has today's contributions" "True" "$(echo "$HM" | json "any(x['day']=='${TODAY}' and x['commits']>=4 and x['issues']>=2 for x in d['days'])")"
check_eq "heatmap levels computed" "True" "$(echo "$HM" | json "all(0 <= x['level'] <= 4 for x in d['days']) and d['max'] >= 1")"
check_eq "heatmap is per-user (alice has fewer)" "True" "$(api GET /users/alice/heatmap | json "d['total'] < ${HM:+$(echo "$HM" | json "d['total']")}")"
check_eq "orgs have no heatmap" "404" "$(api POST /orgs '{"username":"acme-org"}' >/dev/null; api_status GET /users/acme-org/heatmap)"

# ---------------------------------------------------------------------------
section "Admin: cron jobs, queues, tasks"
CRON="$(api GET /admin/cron)"
check_eq "cron jobs listed" "cleanup_audit,cleanup_tokens,code_index,mirror_sync,package_cleanup,repo_gc,stats_refresh" "$(echo "$CRON" | json "','.join(sorted(j['name'] for j in d))")"
for job in stats_refresh cleanup_tokens cleanup_audit repo_gc package_cleanup code_index mirror_sync; do
  R="$(api POST "/admin/cron/${job}/run")"
  check_eq "cron ${job} runs on demand" "success" "$(echo "$R" | json "d['lastStatus']")"
done
check_contains "stats job summary" "repositories measured" "$(api GET /admin/cron | json "[j['lastSummary'] for j in d if j['name']=='stats_refresh'][0]")"
check_eq "unknown job" "404" "$(api_status POST /admin/cron/nope/run)"
check_eq "cron requires admin" "403" "$(api_status_as "$ALICE" GET /admin/cron)"
Q="$(api GET /admin/queues)"
check_eq "queue overview" "True" "$(echo "$Q" | json "'webhooks' in d and 'actions' in d and isinstance(d['tasks'], list)")"
check_contains "index tasks visible" "index" "$(api GET '/admin/tasks?kind=index' | json "','.join(set(t['kind'] for t in d['data']))")"
check_eq "admin queue pages" "200" "$(api_status GET /admin/queues/actions)"
check_eq "admin webhook queue" "200" "$(api_status GET '/admin/queues/webhooks?status=failed')"
check_eq "audit entry for manual cron run" "True" "$(api GET '/admin/audit-logs?action=admin.cron_run' | json "len(d['data']) >= 7")"
check "log: manual cron runs logged" grep -q '"module":"cron".*"trigger":"manual".*job stats_refresh finished' "${WORK}/server.log"

ERRS="$(grep -E '"level":(50|60)' "${WORK}/server.log" | cut -c1-400 || true)"
check_eq "log: no unexpected errors" "" "$ERRS"
summary
