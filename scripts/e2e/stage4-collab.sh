#!/usr/bin/env bash
# Stage 4a end-to-end test: pull requests, reviews, issues, kanban, wiki,
# webhooks and notifications, driven with the real git CLI and HTTP API.
#
# Usage: scripts/e2e/stage4-collab.sh <sqlite|postgres|mysql>
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
E2E_EXTRA_ENV="LIGHTGIT__WEBHOOK__RETRY_BACKOFF=1s" e2e_start "${1:-sqlite}"
W="${WORK}/w"; mkdir -p "$W"

ALICE="$(e2e_user alice)"
BOB="$(e2e_user bob)"
A_HTTP="http://alice:${ALICE}@127.0.0.1:${HTTP_PORT}"

# ---------------------------------------------------------------------------
section "Webhook receiver"
HOOK_PORT=$((HTTP_PORT + 2))
HOOK_LOG="${WORK}/hooks.jsonl"
python3 - "$HOOK_PORT" "$HOOK_LOG" <<'PY' &
import http.server, json, sys, hmac, hashlib
port, log = int(sys.argv[1]), sys.argv[2]
fail_first = {"n": 0}
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        sig = self.headers.get("X-LightGit-Signature-256", "")
        ok = sig == "sha256=" + hmac.new(b"s3cr3t", body, hashlib.sha256).hexdigest()
        path = self.path
        status = 200
        if path == "/flaky" and fail_first["n"] < 2:
            fail_first["n"] += 1
            status = 500
        with open(log, "a") as f:
            f.write(json.dumps({"path": path, "event": self.headers.get("X-LightGit-Event"), "delivery": self.headers.get("X-LightGit-Delivery"), "sig_ok": ok, "status": status, "body": json.loads(body or b"{}")}) + "\n")
        self.send_response(status); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
PY
E2E_EXTRA_PIDS="$!"
sleep 0.5
hooks() { cat "$HOOK_LOG" 2>/dev/null || true; }
wait_for() { # wait_for <seconds> <command...>
  local t="$1"; shift
  for _ in $(seq 1 $((t * 4))); do "$@" >/dev/null 2>&1 && return 0; sleep 0.25; done
  return 1
}

# ---------------------------------------------------------------------------
section "Setup: repository, fork, webhook"
api POST /user/repos '{"name":"app","autoInit":true}' >/dev/null
HOOK="$(api POST /repos/root/app/webhooks "{\"url\":\"http://127.0.0.1:${HOOK_PORT}/hook\",\"secret\":\"s3cr3t\",\"events\":[\"push\",\"pull_request\",\"pull_request_review\",\"issues\",\"issue_comment\",\"wiki\",\"create\",\"release\"]}")"
HOOK_ID="$(echo "$HOOK" | json "d['id']")"
check_eq "create repo webhook" "True" "$(echo "$HOOK" | json "d['hasSecret']")"
check_eq "webhook to blocked private address rejected" "422" "$(api_status POST /repos/root/app/webhooks '{"url":"http://169.254.169.254/latest","events":["push"]}')"
api PUT /repos/root/app/collaborators/bob '{"permission":"write"}' >/dev/null
api_as "$ALICE" POST /repos/root/app/forks '{}' >/dev/null

g clone -q "${GIT_HTTP}/root/app.git" "$W/app"
cd "$W/app"
printf 'one\ntwo\nthree\nfour\nfive\n' > lines.txt && printf 'shared\n' > conflict.txt
g add . && g commit -qm "Base content" && g push -q origin main
check "push event delivered with valid signature" wait_for 15 bash -c "grep -q '\"event\": \"push\".*\"sig_ok\": true' '$HOOK_LOG'"

# ---------------------------------------------------------------------------
section "Issues, labels, milestones"
L_BUG="$(api POST /repos/root/app/labels '{"name":"bug","color":"#d73a4a"}' | json "d['id']")"
L_P1="$(api POST /repos/root/app/labels '{"name":"priority/high","color":"#b60205","exclusive":true}' | json "d['id']")"
L_P2="$(api POST /repos/root/app/labels '{"name":"priority/low","color":"#0e8a16","exclusive":true}' | json "d['id']")"
MS="$(api POST /repos/root/app/milestones '{"title":"v1.0","dueDate":"2030-01-01T00:00:00.000Z"}' | json "d['id']")"
I1="$(api POST /repos/root/app/issues "{\"title\":\"Crash on start\",\"body\":\"Steps: run it. cc @bob\",\"labelIds\":[\"${L_BUG}\",\"${L_P1}\"],\"assignees\":[\"bob\"],\"milestoneId\":\"${MS}\"}")"
check_eq "create issue #1 with labels, assignee, milestone" "1|bug,priority/high|bob|v1.0" "$(echo "$I1" | json "f\"{d['number']}|{','.join(sorted(l['name'] for l in d['labels']))}|{','.join(a['username'] for a in d['assignees'])}|{d['milestone']['title']}\"")"
check "issues webhook delivered" wait_for 15 bash -c "grep -q '\"event\": \"issues\".*\"action\": \"opened\"' '$HOOK_LOG'"
check_eq "@mention notified bob" "True" "$(api_as "$BOB" GET /notifications | json "any('#1' in n['title'] for n in d['data'])")"
check_eq "exclusive scoped label replaces sibling" "bug,priority/low" "$(api POST /repos/root/app/issues/1/labels "{\"labelIds\":[\"${L_P2}\"]}" | json "','.join(sorted(l['name'] for l in d['labels']))")"
I2="$(api_as "$ALICE" POST /repos/root/app/issues "{\"title\":\"Docs typo\",\"body\":\"See #1\",\"labelIds\":[\"${L_BUG}\"]}")"
check_eq "non-collaborator can open issue but not set labels" "2|0" "$(echo "$I2" | json "f\"{d['number']}|{len(d['labels'])}\"")"
check_eq "#1 timeline records the reference from #2" "True" "$(api GET /repos/root/app/issues/1/timeline | json "any(i['type']=='event' and i['event']['kind']=='referenced' for i in d)")"
C1="$(api_as "$BOB" POST /repos/root/app/issues/1/comments '{"body":"Reproduced on Linux"}')"
check_eq "comment on issue" "Reproduced on Linux" "$(echo "$C1" | json "d['body']")"
check_eq "reaction on comment" "1" "$(api PUT "/repos/root/app/issues/comments/$(echo "$C1" | json "d['id']")/reactions" '{"content":"+1"}' | json "d[0]['count']")"
check_eq "reaction on issue" "heart" "$(api PUT /repos/root/app/issues/1/reactions '{"content":"heart"}' | json "d[0]['content']")"
check_eq "search: label filter" "1" "$(api GET '/repos/root/app/issues?q=label:bug%20assignee:bob' | json "d['total']")"
check_eq "search: author filter" "2" "$(api GET '/repos/root/app/issues?q=author:alice' | json "d['data'][0]['number']")"
check_eq "lock issue" "True" "$(api PUT /repos/root/app/issues/2/lock '{"reason":"resolved"}' | json "d['locked']")"
check_eq "locked issue refuses non-collaborator comments" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"body":"x"}' "${API}/repos/root/app/issues/2/comments")"
api DELETE /repos/root/app/issues/2/lock >/dev/null
check_eq "close issue" "closed" "$(api PATCH /repos/root/app/issues/2 '{"state":"closed"}' | json "d['state']")"
check_eq "milestone progress counts" "1" "$(api GET /repos/root/app/milestones | json "d[0]['openIssues']")"
check_eq "author can edit own issue" "200" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"title":"Docs typo (fixed)"}' "${API}/repos/root/app/issues/2")"
check_eq "stranger cannot close someone else's issue" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"state":"closed"}' "${API}/repos/root/app/issues/1")"

# closing keyword in a commit on the default branch
I3="$(api POST /repos/root/app/issues '{"title":"Closed by commit"}' | json "d['number']")"
printf 'fix\n' > fix.txt && g add . && g commit -qm "Fix startup crash, fixes #${I3}" && g push -q origin main
check "commit with 'fixes #N' closes the issue" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/app/issues/${I3} | grep -q '\"state\":\"closed\"'"

# ---------------------------------------------------------------------------
section "Pull request from a fork: review and merge commit"
g clone -q "${A_HTTP}/alice/app.git" "$W/fork"
cd "$W/fork"
g pull -q "${GIT_HTTP}/root/app.git" main
g checkout -qb feature-a
sed -i 's/three/THREE/' lines.txt && g commit -qam "Uppercase three"
printf 'new file\n' > added.txt && g add . && g commit -qm "Add file"
g push -q origin feature-a
PR1="$(api_as "$ALICE" POST /repos/root/app/pulls "{\"title\":\"Feature A\",\"body\":\"Closes #1\",\"head\":\"alice:feature-a\",\"base\":\"main\"}")"
check_eq "open cross-fork PR #4" "4|alice:feature-a|2" "$(echo "$PR1" | json "f\"{d['number']}|{d['head']['label']}|{d['numCommits']}\"")"
check_eq "PR mergeable" "mergeable" "$(api GET /repos/root/app/pulls/4 | json "d['mergeableState']")"
check_eq "PR files" "added.txt,lines.txt" "$(api GET /repos/root/app/pulls/4/files | json "','.join(sorted(f['newPath'] for f in d['files']))")"
check_eq "PR commits" "Uppercase three,Add file" "$(api GET /repos/root/app/pulls/4/commits | json "','.join(c['title'] for c in d)")"
check "pull_request opened webhook" wait_for 15 bash -c "grep -q '\"event\": \"pull_request\".*\"action\": \"opened\"' '$HOOK_LOG'"
check_eq "duplicate PR for same branches rejected" "409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"title":"dup","head":"alice:feature-a","base":"main"}' "${API}/repos/root/app/pulls")"

check_eq "request bob as reviewer" "bob" "$(api POST /repos/root/app/pulls/4/requested_reviewers '{"reviewers":["bob"]}' | json "d['requestedReviewers'][0]['username']")"
check_eq "bob notified of review request" "True" "$(api_as "$BOB" GET /notifications | json "any(n['kind']=='review_request' for n in d['data'])")"
REV="$(api_as "$BOB" POST /repos/root/app/pulls/4/reviews '{"event":"REQUEST_CHANGES","body":"Please adjust","comments":[{"path":"lines.txt","side":"RIGHT","line":3,"body":"Why uppercase?"}]}')"
check_eq "inline review with REQUEST_CHANGES" "changes_requested" "$(echo "$REV" | json "d['state']")"
THREAD="$(api GET /repos/root/app/pulls/4/comments)"
check_eq "inline thread anchored on lines.txt:3" "lines.txt:3:RIGHT" "$(echo "$THREAD" | json "f\"{d[0]['path']}:{d[0]['line']}:{d[0]['side']}\"")"
check_contains "thread keeps the diff hunk" "+THREE" "$(echo "$THREAD" | json "d[0]['diffHunk']")"
TID="$(echo "$THREAD" | json "d[0]['id']")"
check_eq "reply to thread" "201" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d "{\"replyTo\":\"${TID}\",\"body\":\"For emphasis\"}" "${API}/repos/root/app/pulls/4/comments")"
check_eq "comment on a line outside the diff rejected" "422" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${BOB}" -H 'content-type: application/json' -d '{"path":"lines.txt","line":99,"body":"x"}' "${API}/repos/root/app/pulls/4/comments")"
check_eq "author cannot approve own PR" "422" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"event":"APPROVE"}' "${API}/repos/root/app/pulls/4/reviews")"
check_eq "review state is changes_requested" "changes_requested" "$(api GET /repos/root/app/pulls/4 | json "d['reviewState']")"

# protection: 1 approval required -> blocked
api POST /repos/root/app/branch-protections '{"pattern":"main","requiredApprovals":1,"dismissStaleApprovals":true,"blockForcePush":true,"enforceForAdmins":true}' >/dev/null
check_eq "merge blocked without approval" "False" "$(api GET /repos/root/app/pulls/4/merge | json "d['mergeable']")"
check_eq "merge attempt rejected (409)" "409" "$(api_status POST /repos/root/app/pulls/4/merge '{"style":"merge"}')"

# push a new commit -> thread becomes outdated
sed -i 's/THREE/Three/' lines.txt && g commit -qam "Address review" && g push -q origin feature-a
check "PR synchronized after push to fork" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/app/pulls/4 | grep -q '\"numCommits\":3'"
check_eq "review thread marked outdated" "True" "$(api GET /repos/root/app/pulls/4/comments | json "d[0]['isOutdated']")"
check_eq "resolve thread" "True" "$(api POST "/repos/root/app/pulls/4/comments/${TID}/resolve" | json "d['resolved']")"
check_eq "thread is resolved" "True" "$(api GET /repos/root/app/pulls/4/comments | json "d[0]['isResolved']")"
check_eq "bob approves" "approved" "$(api_as "$BOB" POST /repos/root/app/pulls/4/reviews '{"event":"APPROVE","body":"LGTM"}' | json "d['state']")"
check_eq "merge now allowed" "True" "$(api GET /repos/root/app/pulls/4/merge | json "d['mergeable']")"
check "pull_request_review webhook" wait_for 15 bash -c "grep -q '\"event\": \"pull_request_review\"' '$HOOK_LOG'"
M1="$(api POST /repos/root/app/pulls/4/merge '{"style":"merge"}')"
check_eq "merge with merge commit" "merge" "$(echo "$M1" | json "d['style']")"
cd "$W/app" && g pull -q origin main
check_eq "merge commit has two parents" "2" "$(g log -1 --format=%P | wc -w | tr -d ' ')"
check_eq "merged content on main" "Three" "$(sed -n 3p lines.txt)"
check_eq "PR state merged" "merged" "$(api GET /repos/root/app/pulls/4 | json "d['state']")"
check_eq "'Closes #1' closed the linked issue" "closed" "$(api GET /repos/root/app/issues/1 | json "d['state']")"
check "pull_request closed (merged) webhook" wait_for 15 bash -c "grep -q '\"event\": \"pull_request\".*\"merged\": true' '$HOOK_LOG'"
api DELETE "/repos/root/app/branch-protections/$(api GET /repos/root/app/branch-protections | json "d[0]['id']")" >/dev/null

# ---------------------------------------------------------------------------
section "Squash and rebase merges"
cd "$W/app"
g checkout -qb feat-squash && printf 's1\n' > s.txt && g add . && g commit -qm "s1" && printf 's2\n' >> s.txt && g commit -qam "s2" && g push -q origin feat-squash
PR_S="$(api_as "$BOB" POST /repos/root/app/pulls '{"title":"Squash me","head":"feat-squash","base":"main"}' | json "d['number']")"
api POST "/repos/root/app/pulls/${PR_S}/merge" '{"style":"squash"}' >/dev/null
g checkout -q main && g pull -q origin main
check_eq "squash produces a single commit" "Squash me (#${PR_S})" "$(g log -1 --format=%s)"
check_eq "squash commit has one parent" "1" "$(g log -1 --format=%P | wc -w | tr -d ' ')"
check_eq "squash commit authored by PR author" "bob" "$(g log -1 --format=%an)"

g checkout -qb feat-rebase && printf 'r1\n' > r.txt && g add . && g commit -qm "r1" && printf 'r2\n' >> r.txt && g commit -qam "r2" && g push -q origin feat-rebase
g checkout -q main && printf 'main moved\n' > moved.txt && g add . && g commit -qm "main moved" && g push -q origin main
PR_R="$(api POST /repos/root/app/pulls '{"title":"Rebase me","head":"feat-rebase","base":"main"}' | json "d['number']")"
api POST "/repos/root/app/pulls/${PR_R}/merge" '{"style":"rebase","deleteBranch":true}' >/dev/null
g pull -q origin main
check_eq "rebase replays commits linearly" "r2,r1,main moved" "$(g log -3 --format=%s | paste -sd, -)"
check_eq "rebased commits have one parent" "1" "$(g log -1 --format=%P | wc -w | tr -d ' ')"
check_eq "head branch deleted after merge" "" "$(g ls-remote --heads origin feat-rebase)"

# ---------------------------------------------------------------------------
section "Conflicts and update branch"
g checkout -qb feat-conflict && printf 'branch side\n' > conflict.txt && g commit -qam "branch change" && g push -q origin feat-conflict
g checkout -q main && printf 'main side\n' > conflict.txt && g commit -qam "main change" && g push -q origin main
PR_C="$(api POST /repos/root/app/pulls '{"title":"Conflicting","head":"feat-conflict","base":"main"}' | json "d['number']")"
check_eq "conflict detected" "conflicting" "$(api GET "/repos/root/app/pulls/${PR_C}" | json "d['mergeableState']")"
check_eq "conflicting file listed" "conflict.txt" "$(api GET "/repos/root/app/pulls/${PR_C}" | json "','.join(d['conflictedFiles'])")"
check_eq "conflicting PR cannot be merged" "409" "$(api_status POST "/repos/root/app/pulls/${PR_C}/merge" '{"style":"merge"}')"
check_eq "update branch refused on conflict" "409" "$(api_status POST "/repos/root/app/pulls/${PR_C}/update" '{"style":"merge"}')"
g checkout -q feat-conflict && g merge -q -X theirs -m "Resolve" origin/main >/dev/null 2>&1 || { g checkout -q --theirs conflict.txt; g commit -qam "Resolve"; }
g push -q origin feat-conflict
check "conflict resolved after push" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/app/pulls/${PR_C} | grep -q '\"mergeableState\":\"mergeable\"'"
g checkout -q main && printf 'ahead\n' > ahead.txt && g add . && g commit -qm "main ahead" && g push -q origin main
check_eq "update branch (merge base into head)" "200" "$(api_status POST "/repos/root/app/pulls/${PR_C}/update" '{"style":"merge"}')"
check "head contains base after update" bash -c "GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/app' fetch -q origin && GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/app' merge-base --is-ancestor origin/main origin/feat-conflict"
check_eq "close PR" "closed" "$(api PATCH "/repos/root/app/pulls/${PR_C}" '{"state":"closed"}' | json "d['state']")"
check_eq "reopen PR" "open" "$(api PATCH "/repos/root/app/pulls/${PR_C}" '{"state":"open"}' | json "d['state']")"
check_eq "draft toggling" "True" "$(api PATCH "/repos/root/app/pulls/${PR_C}" '{"isDraft":true}' | json "d['isDraft']")"
check_eq "draft PR cannot be merged" "False" "$(api GET "/repos/root/app/pulls/${PR_C}/merge" | json "d['mergeable']")"
g checkout -q main && g pull -q origin main && g push -q origin main:refs/heads/same-as-main
check_contains "PR with no new commits rejected" "no new commits" "$(api POST /repos/root/app/pulls '{"title":"Nothing","head":"same-as-main","base":"main"}')"

# ---------------------------------------------------------------------------
section "Kanban board"
BOARD="$(api POST /repos/root/app/boards '{"title":"Sprint 1","template":"basic_kanban"}')"
BID="$(echo "$BOARD" | json "d['id']")"
COLS="$(echo "$BOARD" | json "','.join(c['id'] for c in d['columns'])")"
TODO="${COLS%%,*}"; REST="${COLS#*,}"; DOING="${REST%%,*}"; DONE="${REST#*,}"
check_eq "board created from template" "To do,In progress,Done" "$(echo "$BOARD" | json "','.join(c['title'] for c in d['columns'])")"
I5="$(api POST /repos/root/app/issues '{"title":"Board task"}' | json "d['number']")"
I6="$(api POST /repos/root/app/issues '{"title":"Second task"}' | json "d['number']")"
B="$(api POST "/repos/root/app/boards/${BID}/cards" "{\"columnId\":\"${TODO}\",\"issue\":${I5}}")"
B="$(api POST "/repos/root/app/boards/${BID}/cards" "{\"columnId\":\"${TODO}\",\"issue\":${I6}}")"
api POST "/repos/root/app/boards/${BID}/cards" "{\"columnId\":\"${TODO}\",\"note\":\"Plain note\"}" >/dev/null
CARD5="$(api GET "/repos/root/app/boards/${BID}" | json "[c['id'] for c in d['columns'][0]['cards'] if c['issue'] and c['issue']['number']==${I5}][0]")"
CARD6="$(api GET "/repos/root/app/boards/${BID}" | json "[c['id'] for c in d['columns'][0]['cards'] if c['issue'] and c['issue']['number']==${I6}][0]")"
check_eq "cards in To do" "3" "$(api GET "/repos/root/app/boards/${BID}" | json "len(d['columns'][0]['cards'])")"
check_eq "reorder: move card 6 to the top" "${I6}" "$(api PATCH "/repos/root/app/boards/${BID}/cards/${CARD6}/move" "{\"columnId\":\"${TODO}\",\"after\":null}" | json "d['columns'][0]['cards'][0]['issue']['number']")"
check_eq "drag card to In progress" "${I5}" "$(api PATCH "/repos/root/app/boards/${BID}/cards/${CARD5}/move" "{\"columnId\":\"${DOING}\",\"after\":null}" | json "d['columns'][1]['cards'][0]['issue']['number']")"
api PATCH "/repos/root/app/boards/${BID}/cards/${CARD5}/move" "{\"columnId\":\"${DONE}\",\"after\":null}" >/dev/null
check_eq "dropping in Done closes the issue" "closed" "$(api GET "/repos/root/app/issues/${I5}" | json "d['state']")"
api PATCH "/repos/root/app/issues/${I6}" '{"state":"closed"}' >/dev/null
check_eq "closing an issue moves its card to Done" "True" "$(api GET "/repos/root/app/boards/${BID}" | json "any(c['issue'] and c['issue']['number']==${I6} for c in d['columns'][2]['cards'])")"
api PATCH "/repos/root/app/issues/${I6}" '{"state":"open"}' >/dev/null
check_eq "reopening moves it back to To do" "True" "$(api GET "/repos/root/app/boards/${BID}" | json "any(c['issue'] and c['issue']['number']==${I6} for c in d['columns'][0]['cards'])")"
check_eq "issue timeline records column move" "True" "$(api GET "/repos/root/app/issues/${I5}/timeline" | json "any(i['type']=='event' and i['event']['kind']=='moved_column' for i in d)")"
api PATCH "/repos/root/app/boards/${BID}/columns/${DOING}" '{"wipLimit":1}' >/dev/null
api PATCH "/repos/root/app/boards/${BID}/cards/${CARD6}/move" "{\"columnId\":\"${DOING}\",\"after\":null}" >/dev/null
I7="$(api POST /repos/root/app/issues '{"title":"Over the limit"}' | json "d['number']")"
check_eq "WIP limit enforced" "422" "$(api_status POST "/repos/root/app/boards/${BID}/cards" "{\"columnId\":\"${DOING}\",\"issue\":${I7}}")"

# ---------------------------------------------------------------------------
section "Wiki"
check_eq "create wiki page" "Home" "$(api POST /repos/root/app/wiki/pages '{"title":"Home","content":"# Welcome\n\nFirst version","message":"Create home"}' | json "d['slug']")"
SHA1="$(api GET /repos/root/app/wiki/pages/Home | json "d['sha']")"
api PUT /repos/root/app/wiki/pages/Home "{\"title\":\"Home\",\"content\":\"# Welcome\\n\\nSecond version\",\"message\":\"Update home\",\"sha\":\"${SHA1}\"}" >/dev/null
check_eq "edit with stale sha rejected (409)" "409" "$(api_status PUT /repos/root/app/wiki/pages/Home "{\"title\":\"Home\",\"content\":\"x\",\"sha\":\"${SHA1}\"}")"
api POST /repos/root/app/wiki/pages '{"title":"_Sidebar","content":"* [[Home]]"}' >/dev/null
api POST /repos/root/app/wiki/pages '{"title":"Getting Started","content":"Install it"}' >/dev/null
check_eq "page list excludes sidebar" "Getting Started,Home" "$(api GET /repos/root/app/wiki/pages | json "','.join(sorted(p['title'] for p in d['pages']))")"
check_eq "sidebar detected" "True" "$(api GET /repos/root/app/wiki/pages | json "d['hasSidebar']")"
HIST="$(api GET /repos/root/app/wiki/pages/Home/revisions)"
check_eq "revision history has 2 entries" "Update home,Create home" "$(echo "$HIST" | json "','.join(r['message'] for r in d)")"
OLD="$(echo "$HIST" | json "d[1]['sha']")"
check_contains "view old revision" "First version" "$(api GET "/repos/root/app/wiki/pages/Home?rev=${OLD}" | json "d['content']")"
api POST /repos/root/app/wiki/pages/Home/revert "{\"rev\":\"${OLD}\"}" >/dev/null
check_contains "revert restores old content" "First version" "$(api GET /repos/root/app/wiki/pages/Home | json "d['content']")"
check_eq "history grows on revert" "3" "$(api GET /repos/root/app/wiki/pages/Home/revisions | json "len(d)")"
g clone -q "${GIT_HTTP}/root/app.wiki.git" "$W/wiki"
check "wiki clonable over HTTP with full history" bash -c "test \$(GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/wiki' rev-list --count HEAD) -ge 5 && test -f '$W/wiki/Home.md'"
cd "$W/wiki" && printf '# Pushed\n\nfrom git\n' > Pushed-Page.md && g add . && g commit -qm "Pushed page" && g push -q origin HEAD
check "page pushed with git appears in the index" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/app/wiki/pages | grep -q 'Pushed Page'"
check_eq "rename page" "Start-Here" "$(api PUT '/repos/root/app/wiki/pages/Getting-Started' '{"title":"Start Here","content":"Install it"}' | json "d['slug']")"
check_eq "delete page" "200" "$(api_status DELETE /repos/root/app/wiki/pages/Start-Here)"
check_eq "stranger cannot edit wiki (403)" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"title":"Hack","content":"x"}' "${API}/repos/root/app/wiki/pages")"
check "wiki webhook delivered" wait_for 15 bash -c "grep -q '\"event\": \"wiki\"' '$HOOK_LOG'"

# ---------------------------------------------------------------------------
section "Webhook deliveries, redelivery and retries"
DELIV="$(api GET "/repos/root/app/webhooks/${HOOK_ID}/deliveries?limit=100")"
check_eq "all deliveries succeeded" "0" "$(echo "$DELIV" | json "len([x for x in d['data'] if x['status']!='success'])")"
check_eq "every received payload has a valid HMAC signature" "0" "$(hooks | python3 -c "import sys,json; print(sum(1 for l in sys.stdin if l.strip() and not json.loads(l)['sig_ok']))")"
DID="$(echo "$DELIV" | json "d['data'][0]['id']")"
DETAIL="$(api GET "/repos/root/app/webhooks/${HOOK_ID}/deliveries/${DID}")"
check_contains "delivery history keeps request headers" "x-lightgit-signature-256" "$(echo "$DETAIL" | json "json.dumps(d['request']['headers'])" 2>/dev/null || echo "$DETAIL")"
check_eq "delivery history keeps response status" "200" "$(echo "$DETAIL" | json "d['responseStatus']")"
BEFORE="$(hooks | wc -l)"
check_eq "redeliver" "202" "$(api_status POST "/repos/root/app/webhooks/${HOOK_ID}/deliveries/${DID}/redeliver")"
check "redelivery received" wait_for 15 bash -c "test \$(wc -l < '$HOOK_LOG') -gt ${BEFORE}"
check_eq "ping test delivery" "202" "$(api_status POST "/repos/root/app/webhooks/${HOOK_ID}/test")"
check "ping received" wait_for 15 bash -c "grep -q '\"event\": \"ping\"' '$HOOK_LOG'"
FLAKY="$(api POST /repos/root/app/webhooks "{\"url\":\"http://127.0.0.1:${HOOK_PORT}/flaky\",\"secret\":\"s3cr3t\",\"events\":[\"issues\"]}" | json "d['id']")"
api POST /repos/root/app/issues '{"title":"Trigger flaky hook"}' >/dev/null
check "failing delivery is retried until it succeeds" wait_for 40 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' '${API}/repos/root/app/webhooks/${FLAKY}/deliveries' | grep -q '\"status\":\"success\",\"attempt\":3'"
check_eq "flaky endpoint saw 3 attempts" "3" "$(grep -c '"path": "/flaky"' "$HOOK_LOG")"
api POST /orgs '{"username":"acme"}' >/dev/null
check_eq "organization webhook" "201" "$(api_status POST /orgs/acme/webhooks "{\"url\":\"http://127.0.0.1:${HOOK_PORT}/org\",\"events\":[\"push\"]}")"
check_eq "system webhook (admin)" "201" "$(api_status POST /admin/webhooks "{\"url\":\"http://127.0.0.1:${HOOK_PORT}/system\",\"events\":[\"repository\"]}")"
api POST /user/repos '{"name":"after-system-hook"}' >/dev/null
check "system hook receives repository events" wait_for 15 bash -c "grep -q '\"path\": \"/system\"' '$HOOK_LOG'"
check_eq "non-admin cannot create system hooks" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d "{\"url\":\"http://127.0.0.1:${HOOK_PORT}/x\",\"events\":[\"push\"]}" "${API}/admin/webhooks")"

# ---------------------------------------------------------------------------
section "Notifications"
NB="$(api_as "$BOB" GET '/notifications?status=all&limit=100')"
check_eq "bob has notifications" "True" "$(echo "$NB" | json "d['total'] > 0")"
NID="$(echo "$NB" | json "d['data'][0]['id']")"
check_eq "mark one as read" "True" "$(api_as "$BOB" PATCH "/notifications/${NID}" '{"status":"read"}' | json "d['ok']")"
check_eq "mark all read" "0" "$(api_as "$BOB" POST /notifications/read-all '{}' | json "d['unread']")"
SSE="$(timeout 3 curl -sN -H "authorization: Bearer ${BOB}" "${API}/notifications/stream" || true)"
check_contains "SSE stream sends unread count" "event: unread" "$SSE"
check_eq "watcher ignoring repo receives nothing new" "0" "$(api_as "$ALICE" PUT /repos/root/app/subscription '{"mode":"ignoring"}' >/dev/null; api_as "$ALICE" POST /notifications/read-all '{}' >/dev/null; api POST /repos/root/app/issues '{"title":"Quiet please"}' >/dev/null; sleep 1; api_as "$ALICE" GET /notifications/count | json "d['unread']")"

# ---------------------------------------------------------------------------
section "Logging"
LOG="${WORK}/server.log"
check "log: PR merges logged by [pulls]" grep -q '"module":"pulls".*merged (squash)' "$LOG"
check "log: webhook deliveries logged" grep -q '"module":"webhooks".*delivered (200' "$LOG"
check "log: webhook retries logged" grep -q '"module":"webhooks".*retry 1/' "$LOG"
check "log: wiki edits logged" grep -q '"module":"wiki".*wiki page updated' "$LOG"
# A delivery whose URL embeds credentials fails inside undici, whose error
# echoes the raw URL. The logged/stored error must be redacted like the URL.
LEAK_HOOK="$(api POST /repos/root/app/webhooks "{\"url\":\"http://hookuser:hookpass123@127.0.0.1:${HOOK_PORT}/leak?token=leaktoken123\",\"secret\":\"leaksecret123\",\"events\":[\"issues\"]}" | json "d['id']")"
api POST /repos/root/app/issues '{"title":"Trigger leak probe"}' >/dev/null
sleep 3
check "log: credentialed webhook URL redacted on failure" grep -q '"module":"webhooks".*hookuser:\*\*\*' "$LOG"
check "log: no credential leak from failed delivery" bash -c "! grep -q 'hookpass123\|leaktoken123\|leaksecret123' '$LOG'"
check "log: issues logged" grep -q '"module":"issues".*issue #1 opened' "$LOG"
check "log: no secrets in logs" bash -c "! grep -q 's3cr3t' '$LOG'"
ERRS="$(grep -E '"level":(50|60)' "$LOG" | cut -c1-400 || true)"
check_eq "log: no unexpected errors" "" "$ERRS"

summary
