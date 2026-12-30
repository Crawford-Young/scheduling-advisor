/** @type {import('jest').Config} */
const app = {
  displayName: 'app',
  preset: 'jest-expo',
  roots: ['<rootDir>/src'],
  moduleNameMapper: {
    // The package sends React Native to its ES module build, which Jest does not load on Node 22.
    '^lucide-react-native$':
      '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
    '\\.css$': '<rootDir>/test/style-stub.js',
    '^@/(.*)$': '<rootDir>/src/$1',
  },
}

/** The repo's own ESLint rule runs in plain Node, without the app's preset and transforms. */
const lintRules = {
  displayName: 'eslint-rules',
  testEnvironment: 'node',
  roots: ['<rootDir>/eslint-rules'],
  transform: {},
}

/** @type {import('jest').Config} */
module.exports = {
  projects: [app, lintRules],
  collectCoverageFrom: [
    '<rootDir>/src/**/*.{ts,tsx}',
    '!**/*.test.{ts,tsx}',
    // Route files that only re-export a screen.
    '!<rootDir>/src/app/\\(tabs\\)/index.tsx',
    '!<rootDir>/src/app/\\(tabs\\)/me.tsx',
  ],
  coverageThreshold: {
    global: { statements: 100, branches: 97, functions: 100, lines: 100 },
  },
}
