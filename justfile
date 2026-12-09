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

# Run the Postgres integration tests (needs E2E_PG_URL: a disposable local database, wiped)
integration:
    pnpm exec vitest run -c vitest.integration.config.ts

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

# Drizzle Studio
db-studio:
    pnpm exec drizzle-kit studio
