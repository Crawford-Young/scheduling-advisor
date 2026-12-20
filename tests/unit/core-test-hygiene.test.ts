import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const CORE_DIR = 'src/server/core'

/** The core's test files that make a mock: each must reset every mock before each case. */
function mockingCoreTests(): string[] {
  return readdirSync(path.join(process.cwd(), CORE_DIR))
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `${CORE_DIR}/${name}`)
    .filter((file) => /\bvi\.(fn|mock|spyOn)\(/.test(read(file)))
}

function read(file: string): string {
  return readFileSync(path.join(process.cwd(), file), 'utf8')
}

/** True when the call is `vi.<method>(...)`. */
function isViCall(node: ts.Node, method: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'vi' &&
    node.expression.name.text === method
  )
}

/**
 * True when the file has a top-level `beforeEach` whose callback calls
 * `vi.resetAllMocks()` as its first statement: every mock, its queued
 * once-values and any implementation a case set, back to how it was made.
 */
function resetsEveryMockFirst(file: string): boolean {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
  return tree.statements.some((statement) => {
    if (!ts.isExpressionStatement(statement)) return false
    const call = statement.expression
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false
    if (call.expression.text !== 'beforeEach') return false
    const [callback] = call.arguments
    if (
      callback === undefined ||
      (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))
    ) {
      return false
    }
    if (!ts.isBlock(callback.body)) return isViCall(callback.body, 'resetAllMocks')
    const [first] = callback.body.statements
    return (
      first !== undefined &&
      ts.isExpressionStatement(first) &&
      isViCall(first.expression, 'resetAllMocks')
    )
  })
}

// #281: `clearAllMocks` keeps a once-value a case queued and did not use, and
// an implementation a case set, so they answer the next case. Each core test
// file resets every mock first, then sets back the defaults its cases share.
describe('core test files', () => {
  it('find the files that mock', () => {
    expect(mockingCoreTests()).toContain(`${CORE_DIR}/series.test.ts`)
  })

  it('reset every mock before each case', () => {
    const missing = mockingCoreTests().filter((file) => !resetsEveryMockFirst(file))
    expect(missing).toEqual([])
  })
})
