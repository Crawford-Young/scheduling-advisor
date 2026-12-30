const path = require('node:path')
const { Linter } = require('eslint')
const rule = require('./pure-imports')

const inPure = path.join(__dirname, '..', 'src', 'pure', 'session', 'timer.ts')
const outside = path.join(__dirname, '..', 'src', 'features', 'today', 'screen.ts')

function reports(code, filename) {
  const linter = new Linter({ cwd: path.join(__dirname, '..') })
  return linter
    .verify(
      code,
      {
        files: ['**/*.ts'],
        languageOptions: { sourceType: 'module', ecmaVersion: 2023 },
        plugins: { phone: { rules: { 'pure-imports': rule } } },
        rules: { 'phone/pure-imports': 'error' },
      },
      { filename },
    )
    .map((message) => message.messageId)
}

describe('pure-imports', () => {
  it.each([
    "import { a } from './format'",
    "import { a } from '../week'",
    "import { a } from '@/pure/week'",
    "export { a } from './format'",
    'export const a = 1',
  ])('lets src/pure/ write %s', (code) => {
    expect(reports(code, inPure)).toEqual([])
  })

  it.each([
    "import { useState } from 'react'",
    "import { a } from 'expo-constants'",
    "import { a } from '@/theme/tokens'",
    "import { a } from '@/pure/../theme/tokens'",
    "import { a } from '../../theme/tokens'",
    "export * from 'react'",
    "export { a } from '../../api/client'",
    "const a = import('react')",
    "const a = require('react')",
    'const a = import(name)',
  ])('refuses %s in src/pure/', (code) => {
    expect(reports(code, inPure)).toEqual(['outside'])
  })

  it('leaves files outside src/pure/ alone', () => {
    expect(reports("import { useState } from 'react'", outside)).toEqual([])
  })
})
