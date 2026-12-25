import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  ROOT,
  TEST_FILE,
  allFiles,
  descendants,
  dynamicSpecifier,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from './support/source-scan'

// src/server/connections holds live tokens and the app's Google client secret
// (docs/agents/auth-and-google.md), so it is plain server-only: no 'use server'
// directive, which would make a function a client-callable endpoint, and only
// the files listed here may import it. Its store is the one reader and writer of
// the `connections` table, so tokens are encrypted, and a broken connection
// marked, in one place. A slice that adds a caller lists it on purpose.

const CONNECTIONS = path.join(ROOT, 'src/server/connections') + path.sep
const USE_SERVER = 'use server'
const TABLE = 'connections'

/** Files outside the directory that may import it. */
const IMPORTERS: readonly string[] = [
  'src/app/api/connect/google/callback/route.ts',
  'src/app/api/connect/outlook/callback/route.ts',
  'src/lib/google-account-sync.ts',
  'src/server/account-delete/google.ts',
  'src/server/actions/google-calendar.ts',
  'src/server/actions/outlook-calendar.ts',
  'src/server/outlook/access.ts',
  'src/server/outlook/oauth.ts',
  'src/server/queries/google-calendar-connection.ts',
  'src/server/queries/outlook-connection.ts',
  'src/server/services/impl/google-calendar.ts',
]

/** The only file that may use the table itself. */
const TABLE_USERS: readonly string[] = ['src/server/connections/store.ts']

/** The whole-tree scan parses every source file; a loaded CI runner needs more than 5 s. */
const SCAN_TIMEOUT_MS = 60_000

const nodesIn = (file: string, source: string): ts.Node[] => descendants(parse(file, source))
const nodesOf = (file: string): ts.Node[] => nodesIn(file, readFileSync(file, 'utf8'))

function reachesConnections(file: string): boolean {
  return nodesOf(file)
    .map((node) => staticSpecifier(node) ?? dynamicSpecifier(node))
    .filter((specifier) => specifier !== null)
    .some((specifier) =>
      resolveSpecifier(file, specifier).some((target) => target.startsWith(CONNECTIONS)),
    )
}

const isSchemaImport = (node: ts.ImportDeclaration): boolean =>
  ts.isStringLiteral(node.moduleSpecifier) && /(?:^|\/)schema$/.test(node.moduleSpecifier.text)

/** The table imported from the schema, or reached as `schema.connections` or `db.query.connections`. */
function usesTable(nodes: readonly ts.Node[]): boolean {
  return nodes.some((node) => {
    if (ts.isImportDeclaration(node)) {
      const names = node.importClause?.namedBindings
      return (
        isSchemaImport(node) &&
        names !== undefined &&
        ts.isNamedImports(names) &&
        names.elements.some((element) => (element.propertyName ?? element.name).text === TABLE)
      )
    }
    return (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === TABLE &&
      /(?:^|\.)(?:schema|query)$/.test(node.expression.getText())
    )
  })
}

const own = allFiles.filter((file) => file.startsWith(CONNECTIONS))
const source = allFiles.filter((file) => !TEST_FILE.test(file))
const relative = (files: readonly string[]): string[] =>
  files.map((file) => path.relative(ROOT, file)).sort()

describe('connections stay on the server', () => {
  it('scans the directory, and sees an import of it', () => {
    const store = path.join(CONNECTIONS, 'store.ts')
    expect(own).toContain(store)
    expect(reachesConnections(path.join(ROOT, IMPORTERS[0]!))).toBe(true)
  })

  it("has no 'use server' directive", () => {
    const marked = own.filter((file) =>
      nodesOf(file).some(
        (node) =>
          ts.isExpressionStatement(node) &&
          ts.isStringLiteral(node.expression) &&
          node.expression.text === USE_SERVER,
      ),
    )
    expect(marked).toEqual([])
  })

  it(
    'is imported only by the listed files',
    () => {
      const importers = source.filter((file) => !file.startsWith(CONNECTIONS))
      expect(relative(importers.filter(reachesConnections))).toEqual(IMPORTERS)
    },
    SCAN_TIMEOUT_MS,
  )

  it(
    'only the store uses the table',
    () => {
      expect(relative(source.filter((file) => usesTable(nodesOf(file))))).toEqual(TABLE_USERS)
    },
    SCAN_TIMEOUT_MS,
  )

  it.each([
    [true, "import { connections } from '@/db/schema'"],
    [true, "import { connections as grants } from '../db/schema'"],
    [true, 'db.select().from(schema.connections)'],
    [true, 'db.query.connections.findFirst()'],
    [false, "import { events } from '@/db/schema'"],
    [false, 'props.connections.map(String)'],
    [false, '// schema.connections'],
  ])('table use is %s in: %s', (expected, text) => {
    expect(usesTable(nodesIn('src/lib/fixture.ts', text))).toBe(expected)
  })
})
