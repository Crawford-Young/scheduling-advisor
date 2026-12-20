import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { NOT_FOUND, NO_TIME } from '@/lib/refusals'

vi.mock('@/db', () => ({ db: {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

const ROOT = process.cwd()
/** Where the core and the MCP tools write their refusal sentences. */
const SCANNED_DIRS = ['src/server/core', 'src/server/mcp']
/** The modules that hold a refusal once, for the core and the tools to share. */
const REFUSAL_MODULES = ['src/lib/refusals.ts', 'src/lib/fixed-refusals.ts']

function sourcesIn(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => `${dir}/${name}`)
}

/** Every top-level `const NAME = '<text>'` of a file, as `[text, 'file:NAME']`. */
function stringConstants(file: string): [string, string][] {
  const tree = ts.createSourceFile(
    file,
    readFileSync(path.join(ROOT, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  return tree.statements.filter(ts.isVariableStatement).flatMap((statement) =>
    statement.declarationList.declarations.flatMap((declared): [string, string][] => {
      const value = declared.initializer
      if (value === undefined || !ts.isStringLiteralLike(value)) return []
      return [[value.text, `${file}:${declared.name.getText()}`]]
    }),
  )
}

// #281: a sentence the core answers and a tool compares against lives once,
// so a copy edited on its own can never turn a refusal into a failure.
describe('core refusals', () => {
  it('are the sentences the core answers', () => {
    expect(NOT_FOUND).toBe('Not found')
    expect(NO_TIME).toBe('This event has no time')
  })

  it('are re-exported by the core modules the MCP tools import them from', async () => {
    const reads = await import('@/server/core/reads')
    const seriesEdit = await import('@/server/core/series-edit')
    expect(reads.NOT_FOUND).toBe(NOT_FOUND)
    expect(seriesEdit.NO_TIME).toBe(NO_TIME)
  })

  it('live in a module with no imports, so anything may share them', () => {
    const source = readFileSync(path.join(ROOT, 'src/lib/refusals.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*import\b/m)
    expect(source).not.toMatch(/\bfrom\s+['"]/)
  })

  it('are not written twice across the core, the MCP tools and the refusal modules', () => {
    const named = new Map<string, string[]>()
    for (const file of [...SCANNED_DIRS.flatMap(sourcesIn), ...REFUSAL_MODULES]) {
      for (const [text, where] of stringConstants(file)) {
        named.set(text, [...(named.get(text) ?? []), where])
      }
    }
    const twice = [...named.values()].filter((places) => places.length > 1)
    expect(twice).toEqual([])
  })
})
