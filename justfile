# Install dependencies
install:
    pnpm install

# Start dev server
dev:
    pnpm dev

# Run unit/integration tests with coverage
test:
    pnpm exec vitest run --coverage

# One shard of the unit suite (CI), e.g. `just test-shard 1 4`: results and raw coverage go to a
# blob report in vitest-blob/. Thresholds are off here, since a shard covers only part of the code.
test-shard $index $total:
    pnpm exec vitest run --shard="$index/$total" --coverage --coverage.reporter=text-summary \
      --coverage.thresholds.statements=0 --coverage.thresholds.branches=0 \
      --coverage.thresholds.functions=0 --coverage.thresholds.lines=0 \
      --reporter=default --reporter=github-actions --reporter=blob \
      --outputFile.blob="vitest-blob/blob-$index-$total.json"

# Merge the shards' blob reports: the whole suite's summary and the coverage thresholds
test-merge:
    pnpm exec vitest run --merge-reports=vitest-blob --coverage

# Run E2E tests; extra arguments go to Playwright (CI passes --shard=n/total).
# No deps check: from a .claude/worktrees checkout it would relink the main node_modules (#640).
[positional-arguments]
e2e *args:
    pnpm --config.verify-deps-before-run=false exec playwright test "$@"

# Run the Postgres integration tests (needs E2E_PG_URL: a disposable local database, wiped)
integration:
    pnpm exec vitest run -c vitest.integration.config.ts

# Write docs/api/api-v1.schema.json, and the phone app's copy, from src/lib/api-v1/contract.ts
api-schema:
    pnpm exec vitest run tests/unit/lib/api-v1/json-schema.test.ts --update
    cp docs/api/api-v1.schema.json phone/src/api/schema.json

# Lint
lint:
    pnpm exec eslint . && pnpm exec prettier --check .

# Type check
typecheck:
    pnpm tsc --noEmit

# Build the browser extension into extension/dist: `live/` and its zip, for the live app.
# For a local app, `node extension/build.mjs --origin=http://localhost:3000` builds `local/`.
extension:
    node extension/build.mjs

# The phone app in phone/: install, type check, lint, format check, tests with coverage, then the
# iOS and Android bundles into phone/dist. CI's `phone` job runs exactly this (docs/agents/phone.md).
[working-directory: 'phone']
phone:
    pnpm install --frozen-lockfile
    pnpm typecheck
    pnpm lint
    pnpm format:check
    pnpm test
    EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 pnpm bundle

# Full CI suite
check: lint typecheck test e2e

# Generate DB migration
migrate-gen:
    pnpm exec drizzle-kit generate

# List pending DB migrations (dry run). Dev/scratch DBs only; DATABASE_URL from .env.local.
# Needs Node 22.9+ (--env-file-if-exists); the repo pins 24.x
migrate:
    node --env-file-if-exists=.env.local scripts/db/migrate.mjs

# Apply pending DB migrations. Dev/scratch DBs only; production goes through the workflow.
# Needs Node 22.9+ (--env-file-if-exists); the repo pins 24.x
migrate-apply:
    APPLY=true node --env-file-if-exists=.env.local scripts/db/migrate.mjs

# Cy eval harness: measure | smoke | sweep | grade | probe | key-check <dir> (dry run unless --confirm-spend; see docs/agents/cy-eval.md)
[positional-arguments]
cy-eval *args:
    node evals/cy/run.mjs "$@"

# Owner-run: one account's Cy chats, rule-scrubbed, to one local file. DATABASE_URL from the environment
[positional-arguments]
cy-eval-export *args:
    @node evals/cy/export-chats.mjs "$@"

# Drizzle Studio
db-studio:
    pnpm exec drizzle-kit studio
