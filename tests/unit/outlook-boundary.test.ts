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

// src/server/outlook handles live Microsoft tokens and the app's client secret
// (docs/agents/outlook-import.md), so it is plain server-only: no 'use server'
// directive, which would make a function a client-callable endpoint, and only
// the files listed here may import it. A slice that adds a caller lists it on
// purpose, after checking that no client bundle reaches that caller.

const OUTLOOK = path.join(ROOT, 'src/server/outlook') + path.sep
const USE_SERVER = 'use server'

/** Files outside the directory that may import it. */
const IMPORTERS: readonly string[] = [
  'src/app/privacy/page.tsx',
  'src/server/actions/outlook-calendar.ts',
  'src/server/google-import/reader.ts',
  'src/server/google-import/runs.ts',
  'src/server/queries/outlook-connection.ts',
  'src/app/api/connect/outlook/callback/route.ts',
]

/** The whole-tree scan parses every source file; a loaded CI runner needs more than 5 s. */
const SCAN_TIMEOUT_MS = 60_000

const nodesOf = (file: string): ts.Node[] => descendants(parse(file, readFileSync(file, 'utf8')))

function reachesOutlook(file: string): boolean {
  return nodesOf(file)
    .map((node) => staticSpecifier(node) ?? dynamicSpecifier(node))
    .filter((specifier) => specifier !== null)
    .some((specifier) =>
      resolveSpecifier(file, specifier).some((target) => target.startsWith(OUTLOOK)),
    )
}

const own = allFiles.filter((file) => file.startsWith(OUTLOOK))

describe('the Outlook client stays on the server', () => {
  it('scans the directory, and sees an import of it', () => {
    const graph = path.join(OUTLOOK, 'graph.ts')
    expect(own).toContain(graph)
    expect(reachesOutlook(graph)).toBe(true)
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
      const importers = allFiles
        .filter((file) => !file.startsWith(OUTLOOK) && !TEST_FILE.test(file))
        .filter(reachesOutlook)
        .map((file) => path.relative(ROOT, file))
      expect(importers).toEqual(IMPORTERS)
    },
    SCAN_TIMEOUT_MS,
  )
})
