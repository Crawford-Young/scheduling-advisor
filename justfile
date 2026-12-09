# Install dependencies
install:
    pnpm install

# Start dev server
dev:
    pnpm dev

# Run unit/integration tests with coverage
test:
    pnpm exec vitest run --coverage

# Run E2E tests
e2e:
    pnpm exec playwright test

# Lint
lint:
    pnpm exec eslint . && pnpm exec prettier --check .

# Type check
typecheck:
    pnpm tsc --noEmit

# Full CI suite
check: lint typecheck test e2e

# Generate DB migration
migrate-gen:
    pnpm exec drizzle-kit generate

# List pending DB migrations (dry run). Dev/scratch DBs only; DATABASE_URL from .env.local
migrate:
    node --env-file-if-exists=.env.local scripts/db/migrate.mjs

# Apply pending DB migrations. Dev/scratch DBs only; production goes through the workflow
migrate-apply:
    APPLY=true node --env-file-if-exists=.env.local scripts/db/migrate.mjs

# Cy eval harness: measure | sweep | grade | probe (dry run unless --confirm-spend; see docs/agents/cy-eval.md)
[positional-arguments]
cy-eval *args:
    node evals/cy/run.mjs "$@"

# Owner-run: one account's Cy chats, rule-scrubbed, to one local file. DATABASE_URL from the environment
[positional-arguments]
cy-eval-export email out:
    @node evals/cy/export-chats.mjs "$1" "$2"

# Drizzle Studio
db-studio:
    pnpm exec drizzle-kit studio
