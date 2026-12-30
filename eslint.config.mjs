import { defineConfig, globalIgnores } from 'eslint/config'
import { fixupConfigRules } from '@eslint/compat'
import nextVitals from 'eslint-config-next/core-web-vitals'
import prettier from 'eslint-config-prettier/flat'
import * as espree from 'espree'

export default defineConfig([
  ...fixupConfigRules(nextVitals),
  {
    // eslint-config-next's bundled Babel parser ships an eslint-scope copy
    // without addGlobals(), which crashes under ESLint 10 — use espree for JS.
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: { parser: espree },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': 'error',
    },
  },
  {
    // docs/agents/mcp-core.md: src/server/core takes the caller's userId as an
    // argument, so only server code that has already verified an identity may
    // import it by value. Types are erased and stay allowed. This rule is the
    // early, in-editor signal; tests/unit/server-core-boundary.test.ts is the
    // full check (it also follows dynamic imports and transitive reach).
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/server/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/server/core', '@/server/core/**', '**/server/core', '**/server/core/**'],
              allowTypeImports: true,
              message:
                'src/server/core takes a userId argument: call it only from src/server, never from a component, hook or page (docs/agents/mcp-core.md).',
            },
          ],
        },
      ],
    },
  },
  {
    // #871 (from #874): every route boundary file declares its return type.
    files: ['src/app/**/error.tsx', 'src/app/**/loading.tsx', 'src/app/**/global-error.tsx'],
    rules: {
      '@typescript-eslint/explicit-module-boundary-types': 'error',
    },
  },
  {
    rules: {
      'no-console': 'error',
    },
  },
  prettier,
  globalIgnores([
    '.superpowers/**',
    '.next/**',
    'out/**',
    'build/**',
    'extension/dist/**',
    // Its own project, with its own lint (docs/agents/phone.md).
    'phone/**',
    'coverage/**',
    'playwright-report/**',
    'test-results/**',
    'storybook-static/**',
    'next-env.d.ts',
  ]),
])
