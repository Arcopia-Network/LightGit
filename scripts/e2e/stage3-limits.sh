#!/usr/bin/env bash
# Push size limit over HTTP (chunked) and SSH with a tiny max_push_size.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
E2E_EXTRA_ENV="LIGHTGIT__GIT__MAX_PUSH_SIZE=200KB" e2e_start "${1:-sqlite}"
W="${WORK}/w"; mkdir -p "$W"
api POST /user/repos '{"name":"limits","autoInit":true}' >/dev/null
g clone -q "${GIT_HTTP}/root/limits.git" "$W/x"
cd "$W/x"
printf 'small\n' > small.txt && g add . && g commit -qm small
check "small push is accepted" g push -q origin main
head -c 2000000 /dev/urandom > big.dat && g add . && g commit -qm big
check_fail "oversized push over HTTP (chunked) is rejected" "" g -c http.postBuffer=65536 push origin main
check_eq "server healthy after oversized push" "200" "$(curl -s -o /dev/null -w '%{http_code}' "${API}/healthz")"
ssh-keygen -q -t ed25519 -N '' -f "$W/k"
api POST /user/keys/ssh "{\"title\":\"k\",\"content\":\"$(cat "$W/k.pub")\"}" >/dev/null
export GIT_SSH_COMMAND="$(ssh_cmd "$W/k")"
check_fail "oversized push over SSH is rejected" "" g push ssh://git@127.0.0.1:${SSH_PORT}/root/limits.git main
check_eq "oversized commit did not land" "small" "$(api GET '/repos/root/limits/commits?limit=1' | json "d['data'][0]['title']")"
summary
