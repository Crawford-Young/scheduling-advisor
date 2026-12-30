import { defineConfig, globalIgnores } from 'eslint/config'
import prettier from 'eslint-config-prettier/flat'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import pureImports from './eslint-rules/pure-imports.js'

export default defineConfig([
  globalIgnores(['.expo/**', 'dist/**', 'coverage/**', 'ios/**', 'android/**', 'expo-env.d.ts']),
  {
    files: ['**/*.ts', '**/*.tsx'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      // `{ secret: _secret, ...rest }` is how a field is left out of a copy.
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    // `expect(object.method)` hands the method over without calling it.
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: { '@typescript-eslint/unbound-method': 'off' },
  },
  {
    // An in-memory version of an async interface has nothing to wait for.
    files: ['**/*.test.ts', '**/*.test.tsx', 'src/demo/**'],
    rules: { '@typescript-eslint/require-await': 'off' },
  },
  reactHooks.configs.flat.recommended,
  {
    files: ['src/pure/**'],
    plugins: { phone: { rules: { 'pure-imports': pureImports } } },
    rules: { 'phone/pure-imports': 'error' },
  },
  {
    files: ['src/**'],
    rules: { 'no-console': 'error' },
  },
  prettier,
])
