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

# List pending DB migrations (dry run; DATABASE_URL from the environment)
migrate:
    node scripts/db/migrate.mjs

# Apply pending DB migrations (DATABASE_URL from the environment)
migrate-apply:
    APPLY=true node scripts/db/migrate.mjs

# Drizzle Studio
db-studio:
    pnpm exec drizzle-kit studio
