#!/usr/bin/env bash
# Stage 3 end-to-end test: repositories, Smart HTTP, SSH, deploy keys, LFS,
# GPG/SSH commit signatures, branch protection and releases, using the real
# git / ssh / gpg / git-lfs command line tools.
#
# Usage: scripts/e2e/stage3.sh <sqlite|postgres|mysql>
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
e2e_start "${1:-sqlite}"

W="${WORK}/w"; mkdir -p "$W"

# ---------------------------------------------------------------------------
section "Repository lifecycle"
R="$(api POST /user/repos '{"name":"demo","description":"E2E demo","autoInit":true,"gitignore":"Node","license":"MIT"}')"
check_eq "create repo with README/.gitignore/LICENSE" "root/demo" "$(echo "$R" | json "d['fullName']")"
check_eq "initial commit exists (not empty)" "False" "$(echo "$R" | json "d['isEmpty']")"
check_eq "duplicate name rejected (409)" "409" "$(api_status POST /user/repos '{"name":"Demo"}')"
check_eq "reserved-style name rejected (422)" "422" "$(api_status POST /user/repos '{"name":"bad.git"}')"
TREE="$(api GET '/repos/root/demo/tree/')"
check_eq "tree lists the 3 initial files" ".gitignore,LICENSE,README.md" "$(echo "$TREE" | json "','.join(sorted(e['name'] for e in d['entries']))")"
check_contains "LICENSE has MIT text with holder" "Copyright (c) $(date -u +%Y) root" "$(api GET '/repos/root/demo/raw/LICENSE')"
check_eq "anonymous can read public repo" "200" "$(curl -s -o /dev/null -w '%{http_code}' "${API}/repos/root/demo")"

api POST /user/repos '{"name":"secret","visibility":"private","autoInit":true}' >/dev/null
check_eq "anonymous cannot see private repo (404)" "404" "$(curl -s -o /dev/null -w '%{http_code}' "${API}/repos/root/secret")"

# ---------------------------------------------------------------------------
section "Smart HTTP"
check "clone over HTTP (protocol v2)" g clone -q "${GIT_HTTP}/root/demo.git" "$W/demo"
check_fail "anonymous clone of private repo is refused" "" g clone -q "http://127.0.0.1:${HTTP_PORT}/root/secret.git" "$W/x1"
check_fail "wrong token is refused" "" g clone -q "http://root:lgp_wrong@127.0.0.1:${HTTP_PORT}/root/secret.git" "$W/x2"
check "clone private repo with PAT" g clone -q "${GIT_HTTP}/root/secret.git" "$W/secret"
check "anonymous clone of public repo" g clone -q "http://127.0.0.1:${HTTP_PORT}/root/demo.git" "$W/demo-anon"
check "clone with protocol v0" g -c protocol.version=0 clone -q "${GIT_HTTP}/root/demo.git" "$W/demo-v0"
check "shallow clone (--depth 1)" g clone -q --depth 1 "${GIT_HTTP}/root/demo.git" "$W/demo-shallow"

cd "$W/demo"
mkdir -p src && printf 'export const a = 1;\n' > src/index.ts && printf 'line1\nline2\n' > notes.txt
g add . && g commit -qm "Add source files"
check "push over HTTP" g push -q origin main
check_fail "anonymous push is refused" "" g -C "$W/demo-anon" push -q origin main
check_eq "pushed commit visible via API" "Add source files" "$(api GET '/repos/root/demo/commits?limit=1' | json "d['data'][0]['title']")"
check_eq "commit count updated" "2" "$(api GET '/repos/root/demo/commits' | json "d['total']")"
check_eq "file content via API" "export const a = 1;" "$(api GET '/repos/root/demo/contents/src/index.ts' | json "d['content'].strip()")"
check_eq "language detection" "typescript" "$(api GET '/repos/root/demo/contents/src/index.ts' | json "d['language']")"

g checkout -qb feature/login && printf 'feature\n' > feature.txt && g add . && g commit -qm "Feature work"
PUSH_OUT="$(g push origin feature/login 2>&1)"
check_contains "push hint suggests a pull request" "Create a pull request for 'feature/login'" "$PUSH_OUT"
check_eq "branch with slash listed" "feature/login,main" "$(api GET '/repos/root/demo/branches' | json "','.join(sorted(b['name'] for b in d))")"
check_eq "branch ahead count" "1" "$(api GET '/repos/root/demo/branches' | json "[b for b in d if b['name']=='feature/login'][0]['ahead']")"
g checkout -q main

# fetch from a second clone
check "fetch new commits in another clone" g -C "$W/demo-v0" pull -q origin main
check_eq "second clone is up to date" "$(g rev-parse HEAD)" "$(g -C "$W/demo-v0" rev-parse HEAD)"

# ---------------------------------------------------------------------------
section "Code browsing API"
HEAD_SHA="$(g rev-parse HEAD)"
C="$(api GET "/repos/root/demo/commits/${HEAD_SHA}")"
check_eq "commit diff lists added files" "notes.txt,src/index.ts" "$(echo "$C" | json "','.join(sorted(f['newPath'] for f in d['diff']['files']))")"
check_eq "commit diff additions" "3" "$(echo "$C" | json "d['diff']['totalAdditions']")"
CMP="$(api GET '/repos/root/demo/compare/main...feature/login')"
check_eq "compare: 1 commit ahead" "1" "$(echo "$CMP" | json "d['ahead']")"
check_eq "compare: mergeable" "True" "$(echo "$CMP" | json "d['mergeable']")"
BL="$(api GET '/repos/root/demo/blame/notes.txt')"
check_eq "blame covers both lines" "2" "$(echo "$BL" | json "sum(len(r['lines']) for r in d['ranges'])")"
check_eq "blame attributes to head commit" "$HEAD_SHA" "$(echo "$BL" | json "d['ranges'][0]['sha']")"
curl -sS -H "authorization: Bearer ${TOKEN}" -o "$W/a.zip" "${API}/repos/root/demo/archive/main.zip"
check "archive zip is valid and contains files" python3 -c "import zipfile,sys; assert 'demo-main/src/index.ts' in zipfile.ZipFile('$W/a.zip').namelist()"
curl -sS -H "authorization: Bearer ${TOKEN}" -o "$W/a.tgz" "${API}/repos/root/demo/archive/main.tar.gz"
check "archive tar.gz is valid" bash -c "tar tzf '$W/a.tgz' | grep -q 'demo-main/notes.txt'"
check_eq "path traversal rejected" "400" "$(api_status GET '/repos/root/demo/contents/..%2F..%2Fetc%2Fpasswd')"
check_eq "unknown ref is 404" "404" "$(api_status GET '/repos/root/demo/tree/?ref=nope')"

# ---------------------------------------------------------------------------
section "Web editing"
E="$(api POST '/repos/root/demo/contents/docs/guide.md' '{"content":"# Guide\n","message":"Add guide via web"}')"
check_eq "create file via API" "main" "$(echo "$E" | json "d['branch']")"
BLOB="$(api GET '/repos/root/demo/contents/docs/guide.md' | json "d['sha']")"
check_eq "update with stale blob sha is rejected (409)" "409" "$(api_status POST '/repos/root/demo/contents/docs/guide.md' '{"content":"x","message":"m","sha":"0000000000000000000000000000000000000000"}')"
check_eq "update with correct sha" "200" "$(api_status POST '/repos/root/demo/contents/docs/guide.md' "{\"content\":\"# Guide\\n\\nMore.\\n\",\"message\":\"Update guide\",\"sha\":\"${BLOB}\"}")"
check_eq "edit to a new branch" "docs-patch" "$(api POST '/repos/root/demo/contents/docs/extra.md' '{"content":"extra\n","message":"Extra","newBranch":"docs-patch"}' | json "d['branch']")"
check_eq "delete file via API" "200" "$(api_status DELETE '/repos/root/demo/contents/notes.txt' '{"message":"Remove notes"}')"
check_eq "deleted file is gone" "404" "$(api_status GET '/repos/root/demo/contents/notes.txt')"
check "web commits are fetchable by git" g pull -q origin main
check "web-created file present in clone" test -f docs/guide.md

# ---------------------------------------------------------------------------
section "SSH keys and built-in SSH server"
ssh-keygen -q -t ed25519 -N '' -C 'root@e2e' -f "$W/id_ed25519"
ssh-keygen -q -t rsa -b 3072 -N '' -C 'root-rsa@e2e' -f "$W/id_rsa"
ssh-keygen -q -t ecdsa -b 256 -N '' -C 'root-ec@e2e' -f "$W/id_ecdsa"
ssh-keygen -q -t rsa -b 1024 -N '' -f "$W/id_weak" 2>/dev/null || ssh-keygen -q -t rsa -b 1024 -N '' -f "$W/id_weak" || true
ssh-keygen -q -t ed25519 -N '' -f "$W/id_unknown"
addkey() { api POST /user/keys/ssh "{\"title\":\"$1\",\"content\":\"$(cat "$2")\"}"; }
K="$(addkey ed "$W/id_ed25519.pub")"
check_eq "add ED25519 key: fingerprint matches ssh-keygen" "$(ssh-keygen -lf "$W/id_ed25519.pub" | awk '{print $2}')" "$(echo "$K" | json "d['fingerprint']")"
K="$(addkey rsa "$W/id_rsa.pub")"
check_eq "add RSA key: bits detected" "3072" "$(echo "$K" | json "d['bits']")"
check_eq "add ECDSA key" "ecdsa-sha2-nistp256" "$(addkey ec "$W/id_ecdsa.pub" | json "d['keyType']")"
[[ -f "$W/id_weak.pub" ]] && check_contains "weak RSA key rejected" "at least 2048 bits" "$(addkey weak "$W/id_weak.pub")"
check_eq "duplicate key rejected (409)" "409" "$(api_status POST /user/keys/ssh "{\"title\":\"dup\",\"content\":\"$(cat "$W/id_ed25519.pub")\"}")"
check_contains "private key rejected" "private key" "$(api POST /user/keys/ssh "{\"title\":\"p\",\"content\":$(python3 -c "import json,sys;print(json.dumps(open('$W/id_ed25519').read()))")}")"

SSH_URL="ssh://git@127.0.0.1:${SSH_PORT}/root"
export GIT_SSH_COMMAND="$(ssh_cmd "$W/id_ed25519")"
check "clone over SSH (ED25519)" g clone -q "${SSH_URL}/demo.git" "$W/demo-ssh"
check "clone private repo over SSH" g clone -q "${SSH_URL}/secret.git" "$W/secret-ssh"
cd "$W/demo-ssh" && printf 'ssh\n' > ssh.txt && g add . && g commit -qm "Commit over SSH"
check "push over SSH" g push -q origin main
check_eq "SSH push visible via API" "Commit over SSH" "$(api GET '/repos/root/demo/commits?limit=1' | json "d['data'][0]['title']")"
GIT_SSH_COMMAND="$(ssh_cmd "$W/id_rsa")" check "clone over SSH (RSA, rsa-sha2)" g clone -q "${SSH_URL}/demo.git" "$W/demo-rsa"
GIT_SSH_COMMAND="$(ssh_cmd "$W/id_ecdsa")" check "clone over SSH (ECDSA)" g clone -q "${SSH_URL}/demo.git" "$W/demo-ec"
GIT_SSH_COMMAND="$(ssh_cmd "$W/id_unknown")" check_fail "unregistered key is refused" "" g clone -q "${SSH_URL}/demo.git" "$W/x3"
check_contains "interactive shell is refused politely" "does not provide shell access" "$($(ssh_cmd "$W/id_ed25519") git@127.0.0.1 2>&1 || true)"
check_fail "arbitrary commands are refused" "Only git operations" $(ssh_cmd "$W/id_ed25519") git@127.0.0.1 "cat /etc/passwd"
check_fail "missing repo over SSH" "not found" g clone -q "${SSH_URL}/nope.git" "$W/x4"

# ---------------------------------------------------------------------------
section "Deploy keys"
ssh-keygen -q -t ed25519 -N '' -f "$W/deploy_ro"
ssh-keygen -q -t ed25519 -N '' -f "$W/deploy_rw"
check_eq "add read-only deploy key" "False" "$(api POST /repos/root/secret/keys "{\"title\":\"ci-ro\",\"content\":\"$(cat "$W/deploy_ro.pub")\"}" | json "d['writable']")"
check_eq "add read-write deploy key" "True" "$(api POST /repos/root/secret/keys "{\"title\":\"ci-rw\",\"content\":\"$(cat "$W/deploy_rw.pub")\",\"writable\":true}" | json "d['writable']")"
GIT_SSH_COMMAND="$(ssh_cmd "$W/deploy_ro")" check "read-only deploy key can clone its repo" g clone -q "${SSH_URL}/secret.git" "$W/dk-ro"
cd "$W/dk-ro" && printf 'x\n' > dk.txt && g add . && g commit -qm "deploy key commit"
GIT_SSH_COMMAND="$(ssh_cmd "$W/deploy_ro")" check_fail "read-only deploy key cannot push" "" g push -q origin HEAD
GIT_SSH_COMMAND="$(ssh_cmd "$W/deploy_rw")" check "read-write deploy key can push" g push -q origin HEAD
api POST /user/repos '{"name":"other","visibility":"private","autoInit":true}' >/dev/null
GIT_SSH_COMMAND="$(ssh_cmd "$W/deploy_rw")" check_fail "deploy key cannot access another repo" "" g clone -q "${SSH_URL}/other.git" "$W/x5"

# ---------------------------------------------------------------------------
section "Commit signatures (GPG and SSH)"
export GNUPGHOME="$W/gnupg"; mkdir -m 700 -p "$GNUPGHOME"
gpg --batch --quiet --passphrase '' --quick-gen-key 'E2E Tester <root@example.com>' ed25519 sign 1d 2>/dev/null
gpg --batch --quiet --passphrase '' --quick-gen-key 'Stranger <stranger@example.com>' ed25519 sign 1d 2>/dev/null
FPR="$(gpg --list-keys --with-colons root@example.com | awk -F: '/^fpr/{print $10; exit}')"
FPR2="$(gpg --list-keys --with-colons stranger@example.com | awk -F: '/^fpr/{print $10; exit}')"
cd "$W/demo" && g pull -q origin main

sign_commit() { # <file> <message> <git args...>
  printf '%s\n' "$2" > "$1"; g add "$1"; shift; local msg="$1"; shift; g "$@" commit -q -S -m "$msg"; g rev-parse HEAD
}
S1="$(sign_commit s1.txt "signed before key upload" -c user.signingkey="$FPR")"
g push -q origin main
sig() { api GET "/repos/root/demo/commits/$1" | json "(d['signature'] or {}).get('state','unsigned')"; }
check_eq "signed with unregistered key -> unknown_key" "unknown_key" "$(sig "$S1")"

ARMORED="$(gpg --armor --export "$FPR" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')"
GK="$(api POST /user/keys/gpg "{\"publicKeyArmored\":${ARMORED}}")"
check_eq "upload GPG key: fingerprint parsed" "$FPR" "$(echo "$GK" | json "d['fingerprint']")"
check_eq "after key upload the same commit becomes verified" "verified" "$(sig "$S1")"
ARMORED2="$(gpg --armor --export "$FPR2" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')"
check_contains "GPG key with foreign email is rejected" "match a verified email" "$(api POST /user/keys/gpg "{\"publicKeyArmored\":${ARMORED2}}")"

S2="$(sign_commit s2.txt "signed, committer email differs" -c user.signingkey="$FPR" -c user.email=someone-else@example.com)"
U1="$(printf 'u\n' > u.txt; g add u.txt; g commit -qm 'unsigned commit'; g rev-parse HEAD)"
g push -q origin main
check_eq "valid signature but foreign committer email -> unverified" "unverified" "$(sig "$S2")"
check_eq "unsigned commit has no signature" "unsigned" "$(sig "$U1")"
check_eq "commit list carries signature badges" "verified" "$(api GET '/repos/root/demo/commits?limit=10' | json "[c for c in d['data'] if c['sha']=='$S1'][0]['signature']['state']")"

# SSH-signed commit with a registered SSH key
S3="$(printf 'ssh-signed\n' > s3.txt; g add s3.txt; g -c gpg.format=ssh -c user.signingkey="$W/id_ed25519.pub" commit -q -S -m 'ssh signed'; g rev-parse HEAD)"
S4="$(printf 'ssh-unknown\n' > s4.txt; g add s4.txt; g -c gpg.format=ssh -c user.signingkey="$W/id_unknown.pub" commit -q -S -m 'ssh signed unknown'; g rev-parse HEAD)"
g push -q origin main
check_eq "SSH-signed commit (registered key) -> verified" "verified" "$(sig "$S3")"
check_eq "SSH-signed commit (unknown key) -> unknown_key" "unknown_key" "$(sig "$S4")"

# tampered signature: rewrite the commit object keeping the old signature
TAMPERED="$(g cat-file commit "$S1" | sed 's/signed before key upload/tampered message/' | g hash-object -t commit -w --stdin)"
g push -q origin "${TAMPERED}:refs/heads/tampered"
check_eq "tampered signed commit -> bad_signature" "bad_signature" "$(sig "$TAMPERED")"

# The committer date is fixed before gpg runs, so the signature is always
# created later: by a moment normally, by much longer with a passphrase prompt,
# a hardware token or a rebase that keeps the committer date. None of that may
# turn a valid signature into a bad one.
S5="$(printf 'late\n' > s5.txt; g add s5.txt; GIT_COMMITTER_DATE="$(date -d '-3 seconds' '+%s %z')" g -c user.signingkey="$FPR" commit -q -S -m 'signed 3s after the committer date'; g rev-parse HEAD)"
S6="$(printf 'old\n' > s6.txt; g add s6.txt; GIT_COMMITTER_DATE="$(date -d '-2 days' '+%s %z')" g -c user.signingkey="$FPR" commit -q -S -m 'signed 2 days after the committer date'; g rev-parse HEAD)"
g push -q origin main
check_eq "signature made after the committer date -> verified" "verified" "$(sig "$S5")"
check_eq "signature made long after the committer date -> verified" "verified" "$(sig "$S6")"

# A signature that claims to be created in the future is still refused
printf '#!/bin/sh\nexec gpg --faked-system-time %s --ignore-time-conflict --ignore-valid-from "$@"\n' "$(date -d '+3 days' +%s)" > "$W/gpg-future"
chmod +x "$W/gpg-future"
gpg --batch --quiet --yes --quick-set-expire "$FPR" 30d 2>/dev/null
S7="$(printf 'future\n' > s7.txt; g add s7.txt; g -c gpg.program="$W/gpg-future" -c user.signingkey="$FPR" commit -q -S -m 'signature dated in the future' 2>/dev/null; g rev-parse HEAD)"
g push -q origin "${S7}:refs/heads/future-signature"
check_eq "signature dated in the future -> bad_signature" "bad_signature" "$(sig "$S7")"
g reset -q --hard origin/main

# ---------------------------------------------------------------------------
section "Branch protection"
P="$(api POST /repos/root/demo/branch-protections '{"pattern":"main","blockForcePush":true,"blockDeletion":true,"enforceForAdmins":true}')"
PID_="$(echo "$P" | json "d['id']")"
check_eq "create protection rule" "main" "$(echo "$P" | json "d['pattern']")"
printf 'ok\n' > ok.txt && g add . && g commit -qm "normal push to protected branch"
check "fast-forward push to protected branch allowed" g push -q origin main
g reset -q --hard HEAD~1
check_fail "force push to protected branch rejected" "force push to protected branch" g push --force origin main
check_fail "deleting protected branch rejected" "cannot be deleted" g push origin :main
g pull -q origin main
check_eq "deleting the default branch via API rejected (422)" "422" "$(api_status DELETE '/repos/root/demo/branches/main')"

api PUT "/repos/root/demo/branch-protections/${PID_}" '{"pattern":"main","requireSignedCommits":true,"enforceForAdmins":true}' >/dev/null
printf 'u2\n' > u2.txt && g add . && g commit -qm "unsigned to signed-only branch"
check_fail "unsigned commit rejected on signed-only branch" "requires signed commits" g push origin main
g reset -q --hard HEAD~1
printf 's5\n' > s5.txt && g add . && g -c user.signingkey="$FPR" commit -q -S -m "signed to signed-only branch"
check "signed commit accepted on signed-only branch" g push -q origin main
check_eq "web edit (unsigned) rejected on signed-only branch (403)" "403" "$(api_status POST '/repos/root/demo/contents/web.txt' '{"content":"x","message":"web"}')"

api PUT "/repos/root/demo/branch-protections/${PID_}" '{"pattern":"main","requireLinearHistory":true,"enforceForAdmins":true}' >/dev/null
g checkout -qb side && printf 'side\n' > side.txt && g add . && g commit -qm side && g checkout -q main
printf 'm\n' > m.txt && g add . && g commit -qm main-side && g merge -q --no-ff -m "merge side" side
check_fail "merge commit rejected with linear history" "requires linear history" g push origin main
g reset -q --hard origin/main

api PUT "/repos/root/demo/branch-protections/${PID_}" '{"pattern":"main","requirePullRequest":true,"enforceForAdmins":true}' >/dev/null
printf 'd\n' > d.txt && g add . && g commit -qm "direct push"
check_fail "direct push rejected when PR is required" "through a pull request" g push origin main
g reset -q --hard origin/main

api PUT "/repos/root/demo/branch-protections/${PID_}" '{"pattern":"main","requirePullRequest":true,"enforceForAdmins":false}' >/dev/null
printf 'adm\n' > adm.txt && g add . && g commit -qm "admin bypass"
check "admin bypasses rule when enforceForAdmins=false" g push -q origin main

api POST /repos/root/demo/branch-protections '{"pattern":"release/*","blockDeletion":true,"enforceForAdmins":true}' >/dev/null
g push -q origin main:refs/heads/release/1.0
check_fail "glob rule protects release/1.0 from deletion" "cannot be deleted" g push origin :release/1.0
check "unprotected branch can be deleted" g push -q origin :docs-patch
check_eq "delete rule" "200" "$(api_status DELETE "/repos/root/demo/branch-protections/${PID_}")"

# ---------------------------------------------------------------------------
section "Collaborators and permissions"
ALICE="$(e2e_user alice)"
check_eq "alice cannot see private repo" "404" "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer ${ALICE}" "${API}/repos/root/secret")"
check_fail "alice cannot clone private repo" "" g clone -q "http://alice:${ALICE}@127.0.0.1:${HTTP_PORT}/root/secret.git" "$W/x6"
api PUT /repos/root/secret/collaborators/alice '{"permission":"read"}' >/dev/null
check "read collaborator can clone" g clone -q "http://alice:${ALICE}@127.0.0.1:${HTTP_PORT}/root/secret.git" "$W/alice-secret"
cd "$W/alice-secret" && printf 'a\n' > alice.txt && g add . && g commit -qm "alice"
check_fail "read collaborator cannot push" "" g push -q origin HEAD
api PUT /repos/root/secret/collaborators/alice '{"permission":"write"}' >/dev/null
check "write collaborator can push" g push -q origin HEAD
check_eq "write collaborator cannot change settings (403)" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"description":"x"}' "${API}/repos/root/secret")"

RO_TOKEN="$(curl -sS -b "${WORK}/cookies" -H 'content-type: application/json' -H "origin: ${BASE}" -d '{"name":"ro","scopes":["repo:read"]}' "${API}/user/tokens" | json "d['token']")"
check "read-scoped token can clone" g clone -q "http://root:${RO_TOKEN}@127.0.0.1:${HTTP_PORT}/root/secret.git" "$W/ro-clone"
cd "$W/ro-clone" && printf 'r\n' > ro.txt && g add . && g commit -qm ro
check_fail "read-scoped token cannot push" "" g push -q origin HEAD

# ---------------------------------------------------------------------------
section "Fork, template, transfer, archive, rename, delete"
F="$(api_as "$ALICE" POST /repos/root/demo/forks '{}')"
check_eq "fork created under alice" "alice/demo" "$(echo "$F" | json "d['fullName']")"
check_eq "fork is marked as fork" "True" "$(echo "$F" | json "d['isFork']")"
check "fork is clonable and has history" bash -c "GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git clone -q 'http://alice:${ALICE}@127.0.0.1:${HTTP_PORT}/alice/demo.git' '$W/fork' && test \$(git -C '$W/fork' rev-list --count HEAD) -gt 5"
check_eq "source fork counter" "1" "$(api GET /repos/root/demo | json "d['numForks']")"
check_eq "second fork by same user rejected (409)" "409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${ALICE}" -H 'content-type: application/json' -d '{"name":"demo2"}' "${API}/repos/root/demo/forks")"
check_eq "cross-fork compare works" "0" "$(api GET '/repos/root/demo/compare/main...alice:main' | json "d['ahead']")"

api PATCH /repos/root/demo '{"isTemplate":true}' >/dev/null
T="$(api POST /repos/root/demo/generate '{"name":"from-template"}')"
check_eq "generate from template" "root/from-template" "$(echo "$T" | json "d['fullName']")"
check_eq "generated repo has a single fresh commit" "1" "$(api GET '/repos/root/from-template/commits' | json "d['total']")"
check_eq "generated repo has template files" "200" "$(api_status GET '/repos/root/from-template/contents/src/index.ts')"

check_eq "rename repository" "root/renamed" "$(api PATCH /repos/root/from-template '{"name":"renamed"}' | json "d['fullName']")"
check "renamed repo clonable at new URL" g clone -q "${GIT_HTTP}/root/renamed.git" "$W/renamed"
check_eq "old name is gone" "404" "$(api_status GET /repos/root/from-template)"

api POST /orgs '{"username":"acme"}' >/dev/null
check_eq "transfer to organization" "acme/renamed" "$(api POST /repos/root/renamed/transfer '{"newOwner":"acme"}' | json "d['fullName']")"
check "transferred repo clonable at new owner" g clone -q "${GIT_HTTP}/acme/renamed.git" "$W/acme-renamed"

check_eq "archive repository" "True" "$(api POST /repos/acme/renamed/archive | json "d['isArchived']")"
cd "$W/acme-renamed" && printf 'z\n' > z.txt && g add . && g commit -qm "to archived"
check_fail "push to archived repo rejected" "archived" g push origin HEAD
check_eq "unarchive" "False" "$(api POST /repos/acme/renamed/unarchive | json "d['isArchived']")"
check "push works again after unarchive" g push -q origin HEAD

check_eq "star" "True" "$(api PUT /repos/root/demo/star | json "d['starred']")"
check_eq "star counter" "1" "$(api GET /repos/root/demo | json "d['numStars']")"
check_eq "watch mode" "ignoring" "$(api PUT /repos/root/demo/subscription '{"mode":"ignoring"}' | json "d['mode']")"
check_eq "topics" "git,selfhosted" "$(api PUT /repos/root/demo/topics '{"topics":["Git","selfhosted","bad topic!"]}' | json "','.join(d['topics'])")"
check_eq "languages" "True" "$(api GET /repos/root/demo/languages | json "'typescript' in d")"

check_eq "delete repository" "200" "$(api_status DELETE /repos/acme/renamed)"
check_eq "deleted repo is gone" "404" "$(api_status GET /repos/acme/renamed)"
check "deleted repo removed from disk" bash -c "! test -d '${WORK}/data/repos/acme/renamed.git'"

# ---------------------------------------------------------------------------
section "Mirror / migration"
M="$(api POST /repos/migrate "{\"cloneUrl\":\"${GIT_HTTP}/root/demo.git\",\"name\":\"demo-mirror\",\"isMirror\":true,\"mirrorInterval\":\"1h\"}")"
check_eq "create pull mirror from HTTP URL" "True" "$(echo "$M" | json "d['isMirror']")"
check_eq "mirror has all commits" "$(api GET '/repos/root/demo/commits' | json "d['total']")" "$(api GET '/repos/root/demo-mirror/commits' | json "d['total']")"
check "credentials are not stored in mirror git config" bash -c "! grep -q '${TOKEN}' '${WORK}/data/repos/root/demo-mirror.git/config'"
cd "$W/demo" && g pull -q origin main && printf 'mirror\n' > mirror.txt && g add . && g commit -qm "for mirror" && g push -q origin main
check_eq "mirror sync" "200" "$(api_status POST /repos/root/demo-mirror/mirror/sync)"
check_eq "mirror received the new commit" "for mirror" "$(api GET '/repos/root/demo-mirror/commits?limit=1' | json "d['data'][0]['title']")"
check "clone the mirror" g clone -q "${GIT_HTTP}/root/demo-mirror.git" "$W/mirror"
cd "$W/mirror" && printf 'p\n' > p.txt && g add . && g commit -qm "push to mirror"
check_fail "push to mirror rejected" "mirror" g push origin HEAD
check_eq "migration from file:// path is rejected" "422" "$(api_status POST /repos/migrate '{"cloneUrl":"file:///etc","name":"evil"}')"
check_eq "migration via ext:: transport is rejected" "422" "$(api_status POST /repos/migrate '{"cloneUrl":"ext::sh -c touch% /tmp/pwned","name":"evil2"}')"
check_eq "ssh option injection in host is rejected" "422" "$(api_status POST /repos/migrate '{"cloneUrl":"ssh://-oProxyCommand=touch%20/tmp/pwned/x","name":"evil3"}')"
check "ext:: payload was not executed" test ! -e /tmp/pwned
check_eq "one-off migration (not a mirror)" "False" "$(api POST /repos/migrate "{\"cloneUrl\":\"${GIT_HTTP}/root/demo.git\",\"name\":\"demo-import\"}" | json "d['isMirror']")"

# ---------------------------------------------------------------------------
section "Git LFS"
if command -v git-lfs >/dev/null; then
  cd "$W/demo" && g pull -q origin main
  g lfs track '*.bin' >/dev/null
  head -c 3000000 /dev/urandom > big.bin
  SUM="$(sha256sum big.bin | awk '{print $1}')"
  g add .gitattributes big.bin && g commit -qm "Add LFS object"
  check "push with LFS object over HTTP" g push -q origin main
  check "LFS object stored content-addressed on disk" test -f "${WORK}/data/lfs/${SUM:0:2}/${SUM:2:2}/${SUM}"
  check_eq "API reports LFS pointer" "True" "$(api GET '/repos/root/demo/contents/big.bin' | json "d['isLfs'] and d['lfs']['stored']")"
  check_eq "raw endpoint serves real LFS content" "$SUM" "$(curl -sS -H "authorization: Bearer ${TOKEN}" "${API}/repos/root/demo/raw/big.bin" | sha256sum | awk '{print $1}')"
  check "clone with LFS smudge over HTTP" g clone -q "${GIT_HTTP}/root/demo.git" "$W/lfs-http"
  check_eq "LFS file content intact after HTTP clone" "$SUM" "$(sha256sum "$W/lfs-http/big.bin" | awk '{print $1}')"
  GIT_SSH_COMMAND="$(ssh_cmd "$W/id_ed25519")" check "clone with LFS over SSH (git-lfs-authenticate)" g clone -q "${SSH_URL}/demo.git" "$W/lfs-ssh"
  check_eq "LFS file content intact after SSH clone" "$SUM" "$(sha256sum "$W/lfs-ssh/big.bin" | awk '{print $1}')"
  cd "$W/lfs-ssh" && head -c 100000 /dev/urandom > second.bin && g add second.bin && g commit -qm "LFS over SSH"
  GIT_SSH_COMMAND="$(ssh_cmd "$W/id_ed25519")" check "push LFS object over SSH" g push -q origin main
  cd "$W/demo"
  check_contains "LFS lock" "Locked big.bin" "$(g lfs lock big.bin 2>&1)"
  check_contains "LFS locks list" "big.bin" "$(g lfs locks 2>&1)"
  check_contains "LFS unlock" "Unlocked" "$(g lfs unlock big.bin 2>&1)"
  check_eq "LFS batch without auth on private repo is 401" "401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/vnd.git-lfs+json' -d '{"operation":"download","objects":[]}' "${BASE}/root/secret.git/info/lfs/objects/batch")"
  # A fork must be able to read the LFS objects of its parent
  BOB="$(e2e_user bob)"
  api_as "$BOB" POST /repos/root/demo/forks '{}' >/dev/null
  check "fork clone resolves LFS objects" g clone -q "http://bob:${BOB}@127.0.0.1:${HTTP_PORT}/bob/demo.git" "$W/lfs-fork"
  check_eq "LFS file content intact in fork" "$SUM" "$(sha256sum "$W/lfs-fork/big.bin" 2>/dev/null | awk '{print $1}')"
  api POST /user/repos '{"name":"nolfs","autoInit":true}' >/dev/null
  check_eq "LFS object of another repo is not downloadable" "404" "$(curl -s -o /dev/null -w '%{http_code}' -u "root:${TOKEN}" "${BASE}/root/nolfs.git/info/lfs/objects/${SUM}")"
  BAD="$(printf 'a%.0s' {1..64})"
  check_eq "LFS upload with wrong hash rejected" "422" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -u "root:${TOKEN}" -H 'content-type: application/octet-stream' --data-binary 'hello' "${BASE}/root/demo.git/info/lfs/objects/${BAD}")"
else
  ko "git-lfs is not installed" "install git-lfs to run the LFS checks"
fi

# ---------------------------------------------------------------------------
section "Releases"
cd "$W/demo" && g pull -q origin main
REL="$(api POST /repos/root/demo/releases '{"tagName":"v1.0.0","title":"First release","body":"## Changes\n- everything","isPrerelease":false}')"
RID="$(echo "$REL" | json "d['id']")"
check_eq "create release (creates tag)" "v1.0.0" "$(echo "$REL" | json "d['tagName']")"
check "release tag exists in git" bash -c "GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/demo' fetch -q --tags origin && git -C '$W/demo' rev-parse -q --verify refs/tags/v1.0.0 >/dev/null"
head -c 200000 /dev/urandom > "$W/app.tar.gz"; printf 'checksums\n' > "$W/SHA256SUMS"
UP="$(curl -sS -H "authorization: Bearer ${TOKEN}" -F "file=@$W/app.tar.gz" -F "file=@$W/SHA256SUMS" "${API}/repos/root/demo/releases/${RID}/assets")"
check_eq "upload two assets (multipart)" "2" "$(echo "$UP" | json "len(d)")"
check_eq "asset sha256 recorded" "$(sha256sum "$W/app.tar.gz" | awk '{print $1}')" "$(echo "$UP" | json "[a for a in d if a['name']=='app.tar.gz'][0]['sha256']")"
check_eq "duplicate asset name rejected (409)" "409" "$(curl -sS -o /dev/null -w '%{http_code}' -H "authorization: Bearer ${TOKEN}" -F "file=@$W/app.tar.gz" "${API}/repos/root/demo/releases/${RID}/assets")"
curl -sS -o "$W/dl.tar.gz" "${API}/repos/root/demo/releases/download/v1.0.0/app.tar.gz"
check_eq "anonymous asset download matches" "$(sha256sum "$W/app.tar.gz" | awk '{print $1}')" "$(sha256sum "$W/dl.tar.gz" | awk '{print $1}')"
check_eq "download counter incremented" "1" "$(api GET "/repos/root/demo/releases/${RID}" | json "[a for a in d['assets'] if a['name']=='app.tar.gz'][0]['downloads']")"
check_eq "latest release" "v1.0.0" "$(api GET /repos/root/demo/releases/latest | json "d['tagName']")"
DR="$(api POST /repos/root/demo/releases '{"tagName":"v2.0.0-rc1","title":"RC","isDraft":true,"isPrerelease":true}')"
DRID="$(echo "$DR" | json "d['id']")"
check_eq "draft release is hidden from anonymous" "1" "$(curl -sS "${API}/repos/root/demo/releases" | json "d['total']")"
check "draft does not create the tag" bash -c "! GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/demo' ls-remote --tags origin | grep -q v2.0.0-rc1"
check_eq "publish draft" "False" "$(api PATCH "/repos/root/demo/releases/${DRID}" '{"isDraft":false}' | json "d['isDraft']")"
check "publishing creates the tag" bash -c "GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/demo' ls-remote --tags origin | grep -q v2.0.0-rc1"
check_eq "pre-release is not 'latest'" "v1.0.0" "$(api GET /repos/root/demo/releases/latest | json "d['tagName']")"
check_eq "tags endpoint links release" "True" "$(api GET /repos/root/demo/tags | json "all(t['release'] for t in d if t['name'] in ('v1.0.0','v2.0.0-rc1'))")"
check_eq "delete asset" "200" "$(api_status DELETE "/repos/root/demo/releases/${RID}/assets/$(echo "$UP" | json "d[1]['id']")")"
check_eq "delete release with tag" "200" "$(api_status DELETE "/repos/root/demo/releases/${DRID}?deleteTag=true")"
check "tag removed with release" bash -c "! GIT_CONFIG_GLOBAL='${WORK}/gitconfig' git -C '$W/demo' ls-remote --tags origin | grep -q v2.0.0-rc1"

# ---------------------------------------------------------------------------
section "Hardening (review findings)"
cd "$W/demo" && g pull -q origin main
check_fail "pushing refs/pull/* is refused" "only branches" g push origin HEAD:refs/pull/1/head
check_eq "encoded /%61pi path does not bypass auth" "401" "$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/%61pi/v1/user")"
check_eq "/internal is not reachable without the hook token" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"context":{"repoId":"x"},"updates":[]}' "${BASE}/internal/hooks/post-receive")"
# Abort an upload-pack mid-request: the server must stay healthy and kill the git process
# Python client: send headers + part of a chunked body, then drop the connection
python3 - "${HTTP_PORT}" "${TOKEN}" <<'PY'
import base64, socket, sys, time
port, token = int(sys.argv[1]), sys.argv[2]
s = socket.create_connection(("127.0.0.1", port))
auth = base64.b64encode(f"root:{token}".encode()).decode()
s.sendall((f"POST /root/demo.git/git-upload-pack HTTP/1.1\r\nHost: x\r\nAuthorization: Basic {auth}\r\n"
           "Content-Type: application/x-git-upload-pack-request\r\nTransfer-Encoding: chunked\r\n\r\n"
           "13\r\n0014command=ls-refs\n\r\n").encode())
time.sleep(0.5)
s.close()
PY
sleep 1
check "aborted request: git process terminated (no leak)" bash -c "grep -q -E 'git-upload-pack client disconnected, terminating git|\"user\":\"root\",\"service\":\"git-upload-pack\",\"code\":(128|null)' '${WORK}/server.log'"
check_eq "no git processes left for this server" "0" "$(pgrep -f "${WORK}/data/repos" | wc -l)"
check_eq "completed requests are never reported as aborted" "0" "$(grep -c 'git-receive-pack client disconnected' "${WORK}/server.log")"
check_eq "server healthy after aborted request" "200" "$(curl -s -o /dev/null -w '%{http_code}' "${API}/healthz")"
curl -s -o /dev/null -X POST -u "root:${TOKEN}" -H 'content-type: application/x-git-receive-pack-request' -H 'content-encoding: gzip' --data-binary 'not-gzip' "${BASE}/root/demo.git/git-receive-pack" || true
check_eq "server alive after bad gzip" "200" "$(curl -s -o /dev/null -w '%{http_code}' "${API}/healthz")"

section "Hooks, push log and logging"
check_fail "direct push to the bare repo on disk is refused" "direct pushes" g push "${WORK}/data/repos/root/demo.git" HEAD:refs/heads/bypass
check_eq "internal hook endpoint rejects bad token" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'authorization: Bearer nope' -d '{}' "${BASE}/internal/hooks/pre-receive")"
LOG="${WORK}/server.log"
check "log: push recorded by [push] module" grep -q '"module":"push".*push to root/demo by root' "$LOG"
check "log: SSH session recorded with user and repo" grep -q '"module":"ssh".*SSH git-receive-pack root/demo finished (0)' "$LOG"
check "log: git-http service recorded" grep -q '"module":"git-http".*git-upload-pack root/demo finished (0)' "$LOG"
check "log: protection rejection recorded" grep -q '"module":"protection".*push rejected by branch protection' "$LOG"
check "log: git subprocess commands logged" grep -q '"module":"git".*"msg":"git ' "$LOG"
check "log: audit events mirrored" grep -q '"module":"audit".*repo.create' "$LOG"
check "log: no access token leaked" bash -c "! grep -q '${TOKEN}' '$LOG'"
ERRS="$(grep -E '"level":(50|60)' "$LOG" | grep -v 'migration failed' | cut -c1-400 || true)"
check_eq "log: no unexpected errors" "" "$ERRS"
check_eq "audit log API has repo events" "True" "$(api GET '/admin/audit-logs?action=repo.&limit=100' | json "d['total'] >= 5")"

summary
