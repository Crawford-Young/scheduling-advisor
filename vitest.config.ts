import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

// On CI the workers spend much of the run importing modules, and under that load unrelated
// tests hit vitest's 5 s default: the eval ledger test (#602), goals-privacy's relations scan
// (#1015). The slowdown is suite-wide, so the headroom is suite-wide.
const TEST_TIMEOUT_MS = 15_000

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'happy-dom',
    globals: true,
    testTimeout: TEST_TIMEOUT_MS,
    setupFiles: ['./tests/setup.ts'],
    // phone/ is its own project with its own Jest tests: `just phone`.
    // tests/integration needs a real Postgres: `just integration` (vitest.integration.config.ts).
    exclude: ['**/node_modules/**', '**/tests/e2e/**', '**/tests/integration/**', 'phone/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**', 'evals/**', 'extension/{src,build}/**'],
      exclude: [
        // Process wiring only (the cy-eval entry shims) and data, not code.
        'evals/cy/run.mjs',
        'evals/cy/export-chats.mjs',
        'evals/cy/fixtures/**',
        'evals/cy/rubric.md',
        // The fake browser and fake server the extension's own tests run against.
        'extension/src/test-support/**',
        'src/app/**/*.tsx',
        // Static assets the app router serves from src/app (icons, global CSS).
        'src/app/**/*.{png,ico,css,svg}',
        'src/components/providers/**',
        'src/auth.ts',
        'src/env.ts',
        'src/middleware.ts',
        'src/db/index.ts',
        'src/db/schema.ts',
        'src/db/migrations/**',
        'src/lib/redis.ts',
        'src/lib/logger.ts',
        'src/lib/ai.ts',
        'src/lib/stripe.ts',
        'src/lib/chat/system-prompt.ts',
        'src/proxy.ts',
      ],
      thresholds: {
        statements: 100,
        branches: 97,
        functions: 100,
        lines: 100,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      react: path.resolve(__dirname, './node_modules/react'),
      'react-dom': path.resolve(__dirname, './node_modules/react-dom'),
    },
    dedupe: ['react', 'react-dom'],
  },
})
