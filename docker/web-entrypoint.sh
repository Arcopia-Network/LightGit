#!/bin/sh
# Static assets for the standalone Next.js server. The server itself is started
# by the image's CMD; this only prepares the directories it expects.
set -eu
APP_DIR="${APP_DIR:-/app/apps/web}"
cp -r "${APP_DIR}/.next/static" "${APP_DIR}/.next/standalone/apps/web/.next/static" 2>/dev/null || true
if [ -d "${APP_DIR}/public" ]; then
  cp -r "${APP_DIR}/public" "${APP_DIR}/.next/standalone/apps/web/public" 2>/dev/null || true
fi
exec "$@"
