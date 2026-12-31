/** @type {import('jest').Config} */
const app = {
  displayName: 'app',
  preset: 'jest-expo',
  roots: ['<rootDir>/src'],
  moduleNameMapper: {
    // The package sends React Native to its ES module build, which Jest does not load on Node 22.
    '^lucide-react-native$':
      '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
    // Their native halves are missing in Jest; the packages ship these stand-ins.
    '^@react-native-async-storage/async-storage$':
      '<rootDir>/node_modules/@react-native-async-storage/async-storage/jest/async-storage-mock.js',
    '^@react-native-community/netinfo$':
      '<rootDir>/node_modules/@react-native-community/netinfo/jest/netinfo-mock.js',
    // The stand-ins of jest-expo answer nothing, which the package itself does not get past.
    '^expo-notifications$': '<rootDir>/test/expo-notifications.js',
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
  // The first render of the whole app also compiles it, which a busy machine takes over 5 s for.
  testTimeout: 30_000,
  projects: [app, lintRules],
  collectCoverageFrom: [
    '<rootDir>/src/**/*.{ts,tsx}',
    '!**/*.test.{ts,tsx}',
    // What only the tests use.
    '!**/testing*.{ts,tsx}',
    // Route files that only re-export a screen.
    '!<rootDir>/src/app/sign-in.tsx',
    '!<rootDir>/src/app/\\(app\\)/\\(tabs\\)/calendar.tsx',
    '!<rootDir>/src/app/\\(app\\)/\\(tabs\\)/cy.tsx',
    '!<rootDir>/src/app/oauth/callback.tsx',
    '!<rootDir>/src/app/\\(app\\)/\\(tabs\\)/habits.tsx',
    '!<rootDir>/src/app/\\(app\\)/\\(tabs\\)/index.tsx',
    '!<rootDir>/src/app/\\(app\\)/\\(tabs\\)/me.tsx',
    '!<rootDir>/src/app/\\(app\\)/friends/index.tsx',
    '!<rootDir>/src/app/\\(app\\)/friends/\\[friendshipId\\].tsx',
    '!<rootDir>/src/app/\\(app\\)/session/\\[eventId\\].tsx',
  ],
  coverageThreshold: {
    global: { statements: 100, branches: 97, functions: 100, lines: 100 },
  },
}
