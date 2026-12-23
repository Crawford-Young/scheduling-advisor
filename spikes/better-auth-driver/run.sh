#!/usr/bin/env bash
# Runs the driver check from a scratch package that holds the installs, so
# nothing is installed in the repo. Usage:
#   SPIKE_DIR=/path/to/scratch-package E2E_PG_URL=postgresql://postgres@127.0.0.1:<port>/<name-with-e2e> \
#     spikes/better-auth-driver/run.sh
# DRIVER_CHECK_DRIVER=pool runs the same flows on Better Auth's own neon-serverless
# Pool, DRIVER_CHECK_DRIVER=pg on a node-postgres Pool with attachDatabasePool;
# DRIVER_CHECK_FILE=pool-transaction.test.mjs runs the forced-failure, linking
# retry, dropped connection and latency checks (DRIVER_CHECK_POOL=pg|neon).
# The scratch package needs package.json from this folder installed (npm install).
# E2E_PG_URL must pass tests/e2e/support/disposable-database.mjs: it is wiped.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
: "${SPIKE_DIR:?set SPIKE_DIR to the scratch package}"
: "${E2E_PG_URL:?set E2E_PG_URL to a disposable local database}"

# The spike sources, plus the repo's own Neon shim and fetch preload, unmodified.
cp "$here"/*.mjs "$SPIKE_DIR"/
mkdir -p "$SPIKE_DIR/support"
cp "$repo/tests/e2e/support/neon-shim.mjs" \
  "$repo/tests/e2e/support/neon-fetch-redirect.mjs" \
  "$repo/tests/e2e/support/disposable-database.mjs" "$SPIKE_DIR/support/"

cd "$SPIKE_DIR"
node gen-schema.mjs
rm -rf drizzle
node_modules/.bin/drizzle-kit generate --config drizzle.config.mjs --name better_auth

port="$(node -e 'console.log(new URL(process.argv[1]).port || 5432)' "$E2E_PG_URL")"
export E2E_PG_ALLOW_PORT="$port"
export E2E_NEON_SHIM_PORT="${E2E_NEON_SHIM_PORT:-4610}"
# The same pair vitest.integration.config.ts sets for the fetch preload.
export E2E_NEON_ENDPOINT='https://api.neon-e2e.invalid/sql'
export E2E_NEON_SHIM_URL="http://127.0.0.1:${E2E_NEON_SHIM_PORT}/sql"
# The Pool's WebSocket goes to the local proxy (ws-proxy.mjs) on this port.
export E2E_WS_PROXY_PORT="${E2E_WS_PROXY_PORT:-4620}"

node --import ./support/neon-fetch-redirect.mjs --test-reporter=spec \
  "${DRIVER_CHECK_FILE:-driver-check.test.mjs}"
