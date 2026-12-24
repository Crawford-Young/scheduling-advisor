import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, it, expect } from 'vitest'
import { ROOT, moduleText, parse, sourceFiles } from './support/source-scan'

const SIGNED_IN = path.join(ROOT, 'tests/e2e/signed-in')

/**
 * True when a module takes Playwright's own `test` (by name, or the whole
 * module as a namespace or default), which lacks the fixtures' ad block.
 */
function takesBareTest(source: ts.SourceFile): boolean {
  return source.statements.some((node) => {
    if (!ts.isImportDeclaration(node) || moduleText(node.moduleSpecifier) !== '@playwright/test') {
      return false
    }
    const clause = node.importClause
    if (clause === undefined || clause.isTypeOnly) return false
    if (clause.name !== undefined) return true
    const bindings = clause.namedBindings
    if (bindings === undefined) return false
    if (ts.isNamespaceImport(bindings)) return true
    return bindings.elements.some(
      (element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === 'test',
    )
  })
}

describe('signed-in e2e specs', () => {
  it.each([
    "import { test } from '@playwright/test'",
    "import { expect, test as base } from '@playwright/test'",
    "import * as playwright from '@playwright/test'",
  ])('are caught by: %s', (line) => {
    expect(takesBareTest(parse('a.spec.ts', line))).toBe(true)
  })

  it.each([
    "import type { Page } from '@playwright/test'",
    "import { expect, type Page } from '@playwright/test'",
    "import { test } from '../support/test'",
  ])('are not caught by: %s', (line) => {
    expect(takesBareTest(parse('a.spec.ts', line))).toBe(false)
  })

  it("never take `test` from '@playwright/test', which would load the ad script", () => {
    const specs = sourceFiles(SIGNED_IN).filter((file) => file.endsWith('.spec.ts'))
    expect(specs.length).toBeGreaterThan(0)
    const offenders = specs
      .filter((file) => takesBareTest(parse(file, readFileSync(file, 'utf8'))))
      .map((file) => path.relative(ROOT, file))
    expect(offenders).toEqual([])
  })
})
