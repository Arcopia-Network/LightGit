#!/bin/sh
# Registers the runner on first start (when a registration token is provided)
# and then runs it. The registration token is single use: the long-lived token
# is stored in the config file on the volume.
set -eu
CONFIG="${LIGHTGIT_RUNNER_CONFIG:-/runner-work/.lightgit-runner.json}"
URL="${LIGHTGIT_RUNNER_URL:-http://api:3000}"
NAME="${LIGHTGIT_RUNNER_NAME:-$(hostname)}"
LABELS="${LIGHTGIT_RUNNER_LABELS:-self-hosted,linux,docker}"
EXECUTOR="${LIGHTGIT_RUNNER_EXECUTOR:-docker}"

if [ ! -s "$CONFIG" ]; then
  if [ -z "${LIGHTGIT_RUNNER_REGISTRATION_TOKEN:-}" ]; then
    echo "no runner configuration at $CONFIG and LIGHTGIT_RUNNER_REGISTRATION_TOKEN is empty" >&2
    echo "create a token in the web UI (Settings > Actions > Runners) or in site administration" >&2
    exit 1
  fi
  echo "registering runner \"$NAME\" with $URL"
  node --import tsx src/main.ts register \
    --url "$URL" \
    --token "$LIGHTGIT_RUNNER_REGISTRATION_TOKEN" \
    --name "$NAME" \
    --labels "$LABELS" \
    --executor "$EXECUTOR" \
    --config "$CONFIG"
fi

exec node --import tsx src/main.ts run --config "$CONFIG"
