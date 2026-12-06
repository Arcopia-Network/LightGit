#!/usr/bin/env bash
# Stage 4b end-to-end test: Actions (real runner with shell and docker
# executors, live logs, DAG, matrix, secrets, artifacts, commit statuses,
# dispatch, cancel/rerun) and the package registry (generic + real npm CLI).
#
# Usage: scripts/e2e/stage4-devops.sh <sqlite|postgres|mysql>
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
E2E_EXTRA_ENV="LIGHTGIT__ACTIONS__RUNNER_HEARTBEAT_TIMEOUT=20s" e2e_start "${1:-sqlite}"
W="${WORK}/w"; mkdir -p "$W"
RUNNER_DIR="${E2E_ROOT}/apps/runner"

wait_for() { local t="$1"; shift; for _ in $(seq 1 $((t * 4))); do "$@" >/dev/null 2>&1 && return 0; sleep 0.25; done; return 1; }
run_status() { api GET "/repos/root/ci/actions/runs/$1" | json "d['status']"; }
wait_run() { # wait_run <index> <seconds>
  for _ in $(seq 1 $(($2 * 2))); do
    s="$(run_status "$1" 2>/dev/null || echo '')"
    case "$s" in success|failure|cancelled|skipped|timed_out) echo "$s"; return 0 ;; esac
    sleep 0.5
  done
  echo "timeout($s)"
}

# ---------------------------------------------------------------------------
section "Runner registration"
REG="$(api POST /admin/runners/registration-token | json "d['token']")"
check_eq "registration token issued" "True" "$(echo "$REG" | python3 -c "import sys; print(sys.stdin.read().startswith('lgrt_'))")"
( cd "$RUNNER_DIR" && LIGHTGIT_RUNNER_CONFIG="${WORK}/runner-shell.json" node --import tsx src/main.ts register --url "$BASE" --token "$REG" --name shell-runner --labels linux,e2e --executor shell ) > "${WORK}/runner-register.log" 2>&1
check "runner registered (shell executor)" test -s "${WORK}/runner-shell.json"
check_eq "invalid registration token rejected" "401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"token":"lgrt_invalid_token","name":"x"}' "${API}/actions/runner/register")"
( cd "$RUNNER_DIR" && LIGHTGIT_RUNNER_CONFIG="${WORK}/runner-shell.json" LIGHTGIT_RUNNER_LOG_FORMAT=json LIGHTGIT_RUNNER_CAPACITY=2 exec node --import tsx src/main.ts run --work "${WORK}/runner-work" ) > "${WORK}/runner.log" 2>&1 &
RUNNER_PID=$!
E2E_EXTRA_PIDS="${RUNNER_PID}"
check "runner online" wait_for 20 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/admin/runners | grep -q '\"status\":\"idle\"'"

# ---------------------------------------------------------------------------
section "Workflow: push trigger, DAG, matrix, secrets, outputs, artifacts"
api POST /user/repos '{"name":"ci","autoInit":true}' >/dev/null
api PUT /repos/root/ci/actions/secrets/DEPLOY_KEY '{"value":"super-secret-value-123"}' >/dev/null
api PUT /repos/root/ci/actions/variables/GREETING '{"value":"hello from vars"}' >/dev/null
check_eq "secret values are never returned" "DEPLOY_KEY" "$(api GET /repos/root/ci/actions/secrets | json "','.join(s['name'] + ('!' if 'value' in s else '') for s in d)")"
g clone -q "${GIT_HTTP}/root/ci.git" "$W/ci"
cd "$W/ci"
mkdir -p .workflows src
cat > .workflows/ci.yml <<'YAML'
name: CI
on:
  push:
    branches: [main, 'release/**']
    paths-ignore: ['docs/**']
  pull_request:
  workflow_dispatch:
    inputs:
      target:
        description: Deployment target
        required: true
        default: staging
        type: choice
        options: [staging, production]
env:
  APP_NAME: lightgit-demo
jobs:
  build:
    runs-on: [self-hosted, linux]
    outputs:
      version: ${{ steps.ver.outputs.version }}
    steps:
      - uses: actions/checkout@v4
      - name: Show checkout
        run: |
          test -f src/app.sh
          echo "commit ${GITHUB_SHA} on ${GITHUB_REF_NAME} for ${APP_NAME}"
      - id: ver
        name: Compute version
        run: echo "version=1.2.${GITHUB_RUN_NUMBER}" >> "$GITHUB_OUTPUT"
      - name: Use secret and variable
        env:
          KEY: ${{ secrets.DEPLOY_KEY }}
          GREETING: ${{ vars.GREETING }}
        run: |
          echo "secret is $KEY"
          echo "greeting: $GREETING"
          test "$KEY" = "super-secret-value-123"
      - name: Build artifact
        run: mkdir -p dist && sh src/app.sh > dist/out.txt && cat dist/out.txt
      - uses: actions/upload-artifact@v4
        with:
          name: build-output
          path: dist/out.txt
  test:
    needs: build
    runs-on: self-hosted
    strategy:
      matrix:
        shell: [bash, sh]
        n: [1, 2]
        exclude:
          - shell: sh
            n: 2
    steps:
      - name: Matrix ${{ matrix.shell }} ${{ matrix.n }}
        shell: ${{ matrix.shell }}
        run: echo "matrix ${{ matrix.shell }}-${{ matrix.n }} uses version ${{ needs.build.outputs.version }}"
  skipped-on-push:
    if: github.event_name == 'workflow_dispatch'
    runs-on: self-hosted
    steps:
      - run: echo "only on dispatch for ${{ inputs.target }}"
  report:
    needs: [build, test]
    if: always()
    runs-on: self-hosted
    steps:
      - run: echo "build=${{ needs.build.result }} test=${{ needs.test.result }}"
YAML
printf '#!/bin/sh\necho "app output"\n' > src/app.sh
g add . && g commit -qm "Add CI workflow" && g push -q origin main
SHA="$(g rev-parse HEAD)"
check "run #1 created by push" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/ci/actions/runs | grep -q '\"number\":1'"
# Live log stream (SSE) of the build job while it runs
BUILD_JOB="$(api GET /repos/root/ci/actions/runs/1 | json "[j['id'] for j in d['jobs'] if j['key']=='build'][0]")"
( timeout 60 curl -sN -H "authorization: Bearer ${TOKEN}" "${API}/repos/root/ci/actions/runs/1/jobs/${BUILD_JOB}/logs?follow=1" > "${WORK}/sse.txt" ) &
check_eq "run #1 succeeded" "success" "$(wait_run 1 120)"
RUN1="$(api GET /repos/root/ci/actions/runs/1)"
check_eq "jobs: build, 3 matrix instances, skipped, report" "build:success,report:success,skipped-on-push:skipped,test#1:success,test#2:success,test#3:success" "$(echo "$RUN1" | json "','.join(sorted(j['key']+':'+j['status'] for j in d['jobs']))")"
check_eq "build job output exported" "1.2.1" "$(echo "$RUN1" | json "[j for j in d['jobs'] if j['key']=='build'][0]['outputs']['version']")"
check_eq "steps recorded with status" "success,success,success,success,success,success" "$(echo "$RUN1" | json "','.join(s['status'] for s in [j for j in d['jobs'] if j['key']=='build'][0]['steps'])")"
LOG="$(api GET "/repos/root/ci/actions/runs/1/jobs/${BUILD_JOB}/logs")"
check_contains "log shows the checked-out commit" "commit ${SHA} on main" "$LOG"
check_contains "secret is masked in logs" "secret is ***" "$LOG"
check "secret value never appears in stored logs" bash -c "! grep -rq 'super-secret-value-123' '${WORK}/data/actions/logs'"
check_contains "variables available" "greeting: hello from vars" "$LOG"
TEST_LOG="$(api GET "/repos/root/ci/actions/runs/1/jobs/$(echo "$RUN1" | json "[j['id'] for j in d['jobs'] if j['key']=='test#1'][0]")/logs")"
check_contains "matrix job sees needs outputs" "uses version 1.2.1" "$TEST_LOG"
check_contains "report job ran with always()" "build=success test=success" "$(api GET "/repos/root/ci/actions/runs/1/jobs/$(echo "$RUN1" | json "[j['id'] for j in d['jobs'] if j['key']=='report'][0]")/logs")"
check_contains "SSE stream delivered live log lines" "event: log" "$(cat "${WORK}/sse.txt")"
check_contains "SSE stream ended with the job status" "event: end" "$(cat "${WORK}/sse.txt")"
ART="$(echo "$RUN1" | json "d['artifacts'][0]['id']")"
check_eq "artifact uploaded and downloadable" "app output" "$(curl -s -H "authorization: Bearer ${TOKEN}" "${API}/repos/root/ci/actions/runs/1/artifacts/${ART}" | tr -d '\n')"
check_eq "commit status set from the run" "success" "$(api GET "/repos/root/ci/commits/${SHA}/statuses" | json "d['state']")"

# paths-ignore
mkdir -p docs && echo docs > docs/readme.md && g add . && g commit -qm "docs only" && g push -q origin main
sleep 2
check_eq "paths-ignore skips docs-only pushes" "1" "$(api GET /repos/root/ci/actions/runs | json "d['total']")"
# branch filter
g push -q origin main:refs/heads/feature-x
sleep 2
check_eq "branch filter skips feature-x" "1" "$(api GET /repos/root/ci/actions/runs | json "d['total']")"

# ---------------------------------------------------------------------------
section "Failures, cancel, re-run, dispatch, required status checks"
cat > .workflows/fail.yml <<'YAML'
name: Fails
on: [push]
jobs:
  boom:
    runs-on: self-hosted
    steps:
      - run: echo "before failure"
      - run: exit 3
      - run: echo "never runs"
      - if: failure()
        run: echo "cleanup on failure"
  after:
    needs: boom
    runs-on: self-hosted
    steps:
      - run: echo "should be skipped"
  slow:
    runs-on: self-hosted
    timeout-minutes: 1
    steps:
      - run: sleep 600
YAML
g add . && g commit -qm "Failing workflow" && g push -q origin main
check "failing run created" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' '${API}/repos/root/ci/actions/runs?workflow=.workflows/fail.yml' | grep -q '\"number\"'"
FAIL_IDX="$(api GET '/repos/root/ci/actions/runs?workflow=.workflows/fail.yml' | json "d['data'][0]['number']")"
check "slow job starts" wait_for 60 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/ci/actions/runs/${FAIL_IDX} | python3 -c \"import sys,json; d=json.load(sys.stdin); sys.exit(0 if any(j['key']=='slow' and j['status']=='in_progress' for j in d['jobs']) else 1)\""
check "failing job finishes" wait_for 60 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/ci/actions/runs/${FAIL_IDX} | python3 -c \"import sys,json; d=json.load(sys.stdin); sys.exit(0 if any(j['key']=='boom' and j['status']=='failure' for j in d['jobs']) else 1)\""
check_eq "cancel the running run" "200" "$(api_status POST "/repos/root/ci/actions/runs/${FAIL_IDX}/cancel")"
check_eq "run concluded as failure (boom failed, slow cancelled)" "failure" "$(wait_run "$FAIL_IDX" 60)"
FR="$(api GET "/repos/root/ci/actions/runs/${FAIL_IDX}")"
check_eq "job states after failure + cancel" "after:skipped,boom:failure,slow:cancelled" "$(echo "$FR" | json "','.join(sorted(j['key']+':'+j['status'] for j in d['jobs']))")"
check_eq "failed job exit code recorded" "3" "$(echo "$FR" | json "[j for j in d['jobs'] if j['key']=='boom'][0]['exitCode']")"
check_eq "steps after the failure are skipped, cleanup ran" "success,failure,skipped,success" "$(echo "$FR" | json "','.join(s['status'] for s in [j for j in d['jobs'] if j['key']=='boom'][0]['steps'])")"
check "runner killed the cancelled process" wait_for 20 bash -c "! pgrep -x sleep -a | grep -q ' 600$'"
check_eq "commit status reflects the failure" "failure" "$(api GET "/repos/root/ci/commits/$(g rev-parse HEAD)/statuses" | json "[s['state'] for s in d['statuses'] if s['context'].startswith('Fails')][0]")"
check_eq "re-run failed jobs" "200" "$(api_status POST "/repos/root/ci/actions/runs/${FAIL_IDX}/rerun" '{"failedOnly":true}')"
check "re-run attempt 2 started" wait_for 30 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/repos/root/ci/actions/runs/${FAIL_IDX} | grep -q '\"attempt\":2'"
api POST "/repos/root/ci/actions/runs/${FAIL_IDX}/cancel" >/dev/null 2>&1 || true
wait_run "$FAIL_IDX" 60 >/dev/null
g rm -q .workflows/fail.yml && g commit -qm "remove failing workflow" && g push -q origin main
sleep 1

D="$(api POST /repos/root/ci/actions/workflows/dispatch '{"workflow":".workflows/ci.yml","ref":"main","inputs":{"target":"production"}}')"
DI="$(echo "$D" | json "d['number']")"
check_eq "workflow_dispatch run created" "workflow_dispatch" "$(echo "$D" | json "d['event']")"
check_eq "dispatch run succeeded" "success" "$(wait_run "$DI" 120)"
check_contains "dispatch-only job ran with input" "only on dispatch for production" "$(api GET "/repos/root/ci/actions/runs/${DI}/jobs/$(api GET "/repos/root/ci/actions/runs/${DI}" | json "[j['id'] for j in d['jobs'] if j['key']=='skipped-on-push'][0]")/logs")"
check_eq "invalid dispatch input rejected" "422" "$(api_status POST /repos/root/ci/actions/workflows/dispatch '{"workflow":".workflows/ci.yml","ref":"main","inputs":{"target":"moon"}}')"

check_eq "workflow list shows triggers" "push,pull_request,workflow_dispatch" "$(api GET /repos/root/ci/actions/workflows | json "','.join(d[0]['triggers'])")"
printf 'name: Bad\non: [push]\njobs:\n  x:\n    runs-on: self-hosted\n    steps:\n      - uses: some/unknown-action@v1\n' > .workflows/bad.yml
g add . && g commit -qm "bad workflow" && g push -q origin main
check_contains "invalid workflow reported, not run" "not supported" "$(api GET /repos/root/ci/actions/workflows | json "[w['error'] for w in d if w['path'].endswith('bad.yml')][0]")"
g rm -q .workflows/bad.yml && g commit -qm "remove bad" && g push -q origin main

# Required status check blocks merge until CI passes
api POST /repos/root/ci/branch-protections '{"pattern":"main","requiredStatusChecks":["CI (pull_request)"],"enforceForAdmins":true}' >/dev/null
g checkout -qb pr-branch && echo change > change.txt && g add . && g commit -qm "PR change" && g push -q origin pr-branch
PR="$(api POST /repos/root/ci/pulls '{"title":"CI gated","head":"pr-branch","base":"main"}' | json "d['number']")"
check_contains "merge blocked while required check is pending" "Required status check" "$(api GET "/repos/root/ci/pulls/${PR}/merge" | json "';'.join(d['reasons'])")"
check "pull_request run passes" wait_for 120 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' '${API}/repos/root/ci/commits/$(g rev-parse HEAD)/statuses' | python3 -c \"import sys,json; d=json.load(sys.stdin); sys.exit(0 if any(s['context']=='CI (pull_request)' and s['state']=='success' for s in d['statuses']) else 1)\""
check_eq "merge allowed after CI success" "True" "$(api GET "/repos/root/ci/pulls/${PR}/merge" | json "d['mergeable']")"
g checkout -q main

# ---------------------------------------------------------------------------
section "Docker executor"
if docker info >/dev/null 2>&1 && docker image inspect alpine:3.20 >/dev/null 2>&1; then
  REG2="$(api POST /admin/runners/registration-token | json "d['token']")"
  ( cd "$RUNNER_DIR" && LIGHTGIT_RUNNER_CONFIG="${WORK}/runner-docker.json" node --import tsx src/main.ts register --url "$BASE" --token "$REG2" --name docker-runner --labels linux,docker --executor docker ) > /dev/null 2>&1
  ( cd "$RUNNER_DIR" && LIGHTGIT_RUNNER_CONFIG="${WORK}/runner-docker.json" LIGHTGIT_RUNNER_LOG_FORMAT=json exec node --import tsx src/main.ts run --work "${WORK}/runner-docker-work" ) > "${WORK}/runner-docker.log" 2>&1 &
  E2E_EXTRA_PIDS="${E2E_EXTRA_PIDS} $!"
  cat > .workflows/docker.yml <<'YAML'
name: Docker
on: [push]
jobs:
  in-container:
    runs-on: [self-hosted, docker]
    container: alpine:3.20
    steps:
      - uses: actions/checkout@v4
      - run: |
          cat /etc/os-release | grep -i alpine
          test -f src/app.sh && sh src/app.sh
          mkdir -p dist && sh src/app.sh > dist/out.txt
YAML
  g add . && g commit -qm "Docker workflow" && g push -q origin main
  check "docker run created" wait_for 15 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' '${API}/repos/root/ci/actions/runs?workflow=.workflows/docker.yml' | grep -q '\"number\"'"
  DK="$(api GET '/repos/root/ci/actions/runs?workflow=.workflows/docker.yml' | json "d['data'][0]['number']")"
  check_eq "docker job succeeded" "success" "$(wait_run "$DK" 180)"
  DLOG="$(api GET "/repos/root/ci/actions/runs/${DK}/jobs/$(api GET "/repos/root/ci/actions/runs/${DK}" | json "d['jobs'][0]['id']")/logs")"
  check_contains "step ran inside the alpine container" "Alpine Linux" "$DLOG"
  check_eq "docker job was taken by the docker runner" "docker-runner" "$(api GET "/repos/root/ci/actions/runs/${DK}" | json "d['jobs'][0]['runner']['name']")"
  check "job container removed" bash -c "! docker ps --format '{{.Names}}' | grep -q lightgit-job-"
  check "container job workspace cleaned up by the runner" bash -c "test -z \"\$(ls -A '${WORK}/runner-docker-work' 2>/dev/null)\""
else
  ko "docker is not available for the docker executor test"
fi

# ---------------------------------------------------------------------------
section "Runner liveness"
kill "$RUNNER_PID" 2>/dev/null || true
check "shell runner marked offline after heartbeat timeout" wait_for 60 bash -c "curl -s -H 'authorization: Bearer ${TOKEN}' ${API}/admin/runners | python3 -c \"import sys,json; d=json.load(sys.stdin); sys.exit(0 if [r for r in d if r['name']=='shell-runner'][0]['status']=='offline' else 1)\""

# ---------------------------------------------------------------------------
section "Generic package registry"
head -c 300000 /dev/urandom > "$W/tool.bin"
SUM="$(sha256sum "$W/tool.bin" | awk '{print $1}')"
check_eq "upload generic package" "201" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer ${TOKEN}" -H "x-checksum-sha256: ${SUM}" --data-binary @"$W/tool.bin" "${BASE}/api/packages/root/generic/mytool/1.0.0/tool.bin")"
check_eq "duplicate upload rejected" "409" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer ${TOKEN}" --data-binary @"$W/tool.bin" "${BASE}/api/packages/root/generic/mytool/1.0.0/tool.bin")"
check_eq "wrong checksum rejected" "422" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer ${TOKEN}" -H 'x-checksum-sha256: 0000000000000000000000000000000000000000000000000000000000000000' --data-binary 'abc' "${BASE}/api/packages/root/generic/mytool/1.0.1/x.bin")"
check_eq "anonymous upload rejected" "401" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary 'abc' "${BASE}/api/packages/root/generic/mytool/9.9.9/x.bin")"
check_eq "download matches" "$SUM" "$(curl -s "${BASE}/api/packages/root/generic/mytool/1.0.0/tool.bin" | sha256sum | awk '{print $1}')"
check_eq "package listed with download counter" "1" "$(api GET /packages/root/generic/mytool | json "d['numDownloads']")"
ALICE="$(e2e_user alice)"
check_eq "other users cannot publish under root" "403" "$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer ${ALICE}" --data-binary 'abc' "${BASE}/api/packages/root/generic/mytool/2.0.0/x.bin")"
check_eq "delete generic version" "200" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -H "authorization: Bearer ${TOKEN}" "${BASE}/api/packages/root/generic/mytool/1.0.0")"
check "orphan blob removed" bash -c "! test -f '${WORK}/data/packages/blobs/${SUM:0:2}/${SUM:2:2}/${SUM}'"

# ---------------------------------------------------------------------------
section "npm registry with the real npm CLI"
REGISTRY="${BASE}/api/packages/root/npm/"
NPMRC="$W/npmrc"
printf '@acme:registry=%s\n//127.0.0.1:%s/api/packages/root/npm/:_authToken=%s\n' "$REGISTRY" "$HTTP_PORT" "$TOKEN" > "$NPMRC"
mkdir -p "$W/npm-pkg" && cd "$W/npm-pkg"
cat > package.json <<'JSON'
{ "name": "@acme/hello", "version": "1.0.0", "description": "Hello from LightGit", "main": "index.js", "repository": { "type": "git", "url": "http://localhost/root/ci.git" } }
JSON
echo 'module.exports = () => "hello v1";' > index.js
export npm_config_userconfig="$NPMRC" npm_config_cache="$W/npm-cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
check "npm publish 1.0.0" npm publish --registry "$REGISTRY" --loglevel=error
check_contains "npm whoami" "root" "$(npm whoami --registry "$REGISTRY" 2>&1)"
check_fail "republishing the same version is refused" "" npm publish --registry "$REGISTRY" --loglevel=error
sed -i 's/1.0.0/1.1.0-beta.1/' package.json && echo 'module.exports = () => "hello beta";' > index.js
check "npm publish prerelease with --tag next" npm publish --registry "$REGISTRY" --tag next --loglevel=error
check_eq "npm view versions" "1.0.0,1.1.0-beta.1" "$(npm view @acme/hello versions --json --registry "$REGISTRY" | python3 -c "import sys,json; print(','.join(json.load(sys.stdin)))")"
check_eq "dist-tags latest/next" "1.0.0|1.1.0-beta.1" "$(curl -s -H "authorization: Bearer ${TOKEN}" "${REGISTRY}-/package/@acme%2fhello/dist-tags" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['latest']+'|'+d['next'])")"
check "npm dist-tag add" npm dist-tag add @acme/hello@1.1.0-beta.1 beta --registry "$REGISTRY"
check_contains "dist-tag ls" "beta: 1.1.0-beta.1" "$(npm dist-tag ls @acme/hello --registry "$REGISTRY" 2>&1)"
mkdir -p "$W/npm-consumer" && cd "$W/npm-consumer" && echo '{"name":"consumer","version":"1.0.0"}' > package.json
check "npm install @acme/hello (latest)" npm install @acme/hello --registry "$REGISTRY" --loglevel=error
check_eq "installed latest works" "hello v1" "$(node -e "console.log(require('@acme/hello')())")"
check "npm install @acme/hello@next" npm install @acme/hello@next --registry "$REGISTRY" --loglevel=error
check_eq "installed next works" "hello beta" "$(node -e "console.log(require('@acme/hello')())")"
check_eq "integrity recorded in lockfile" "True" "$(python3 -c "import json; d=json.load(open('package-lock.json')); print(d['packages']['node_modules/@acme/hello']['integrity'].startswith('sha512-'))")"
check_eq "npm package linked to repository" "root/ci" "$(api GET /packages/root/npm/%40acme%2Fhello | json "d['repository']")"
check_eq "repository lists its packages" "@acme/hello" "$(api GET /repos/root/ci/packages | json "d[0]['name']")"
cd "$W/npm-pkg"
check "npm unpublish a version" npm unpublish @acme/hello@1.1.0-beta.1 --registry "$REGISTRY" --force --loglevel=error
check_eq "version removed" "1.0.0" "$(npm view @acme/hello versions --json --registry "$REGISTRY" | python3 -c "import sys,json; v=json.load(sys.stdin); print(v if isinstance(v,str) else ','.join(v))")"
unset npm_config_userconfig
check_eq "private packages hidden from anonymous users" "404" "$(api PATCH /packages/root/npm/%40acme%2Fhello '{"isPrivate":true}' >/dev/null; curl -s -o /dev/null -w '%{http_code}' "${REGISTRY}@acme%2fhello")"

# ---------------------------------------------------------------------------
section "Logging"
LOG="${WORK}/server.log"
check "log: runs logged by [actions]" grep -q '"module":"actions".*workflow run #1 success' "$LOG"
check "log: job assignment logged" grep -q '"module":"actions".*assigned to runner \\"shell-runner\\"' "$LOG"
check "log: runner logs job results" grep -q '"msg":"job \\"build\\" success"' "${WORK}/runner.log"
check "log: package publishes logged" grep -q '"module":"packages".*npm package @acme/hello@1.0.0 published' "$LOG"
check "log: offline runner logged" grep -q 'runner \\"shell-runner\\" is offline' "$LOG"
check "log: no secrets in server or runner logs" bash -c "! grep -q 'super-secret-value-123' '$LOG' '${WORK}/runner.log'"
ERRS="$(grep -E '"level":(50|60)' "$LOG" | cut -c1-400 || true)"
check_eq "log: no unexpected errors" "" "$ERRS"

summary
