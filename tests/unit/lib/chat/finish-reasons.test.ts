// #347: the refused finish reason is defined once, in a client-safe module, and
// both the chat panel (client) and the chat settle helpers (server) read it
// from there. A client component never value-imports a module that reaches
// server-only env, so the shared module imports nothing at all.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reasons'
import {
  SRC,
  allFiles,
  descendants,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from '../../support/source-scan'

const MODULE = path.join(SRC, 'lib', 'chat', 'finish-reasons.ts')
const CHAT_SURFACE = path.join(SRC, 'components', 'chat', 'chat-surface.tsx')
const CHAT_SETTLE = path.join(SRC, 'server', 'chat-settle.ts')

const syntaxOf = (file: string): ts.SourceFile => parse(file, readFileSync(file, 'utf8'))

/** True when `file` declares a variable named `name` of its own. */
function declares(file: string, name: string): boolean {
  return descendants(syntaxOf(file)).some(
    (node) => ts.isVariableDeclaration(node) && node.name.getText() === name,
  )
}

/** True when `file` value-imports `name` from the shared module. */
function importsShared(file: string, name: string): boolean {
  return syntaxOf(file).statements.some(
    (node) =>
      ts.isImportDeclaration(node) &&
      staticSpecifier(node) !== null &&
      resolveSpecifier(file, staticSpecifier(node) ?? '').includes(MODULE) &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some(
        (element) => !element.isTypeOnly && element.name.text === name,
      ),
  )
}

describe('REFUSED_FINISH_REASON', () => {
  it("is the AI SDK's finish reason for an Anthropic refusal", () => {
    expect(REFUSED_FINISH_REASON).toBe('content-filter')
  })

  it('is declared in the shared module only', () => {
    expect(allFiles.filter((file) => declares(file, 'REFUSED_FINISH_REASON'))).toEqual([MODULE])
  })

  it.each([CHAT_SURFACE, CHAT_SETTLE])('is imported from the shared module by %s', (file) => {
    expect(importsShared(file, 'REFUSED_FINISH_REASON')).toBe(true)
  })

  it('lives in a client-safe module: no directive and no imports', () => {
    const { statements } = syntaxOf(MODULE)
    expect(statements[0]?.getText()).not.toMatch(/^['"]use (?:server|client)['"]/)
    expect(statements.filter((node) => staticSpecifier(node) !== null)).toEqual([])
  })
})
