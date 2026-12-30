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
    },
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
