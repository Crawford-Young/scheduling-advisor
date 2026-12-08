import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// cybond-specs#37: src/server/core holds the business logic that takes an
// explicit `userId` (docs/agents/mcp-core.md). Its callers derive that id from
// a verified identity first: `auth()` in a 'use server' wrapper today, an MCP
// access token later. So the core must never become a client-callable
// endpoint ('use server' in a core file, or a 'use server' export taking a
// userId) and must never be bundled into the browser (a 'use client' module
// reaching it through value imports). A 'use server' file is where the walk
// stops: Next replaces it with server references in a client bundle, which is
// how a client component calls the wrappers without reaching the core.

const ROOT = path.resolve(__dirname, '../..')
const SRC = path.join(ROOT, 'src')
const CORE_DIR = path.join(SRC, 'server', 'core')

const SOURCE_FILE = /\.tsx?$/
const TEST_FILE = /\.test\.tsx?$/
/** An exported async function whose first parameter is, or destructures, `userId`. */
const USER_ID_EXPORT =
  /export\s+(?:async\s+function\s+\w+|const\s+\w+\s*=\s*async)\s*\(\s*(?:\{[^}]*\buserId\b|userId\b)/
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const

/** True when `source` opens with the given directive (after a BOM and comments). */
function hasDirective(source: string, directive: 'use client' | 'use server'): boolean {
  const opening = new RegExp(
    `^\\uFEFF?\\s*(?:(?://[^\\n]*\\n|/\\*(?:[^*]|\\*(?!/))*\\*/)\\s*)*['"]${directive}['"]`,
  )
  return opening.test(source)
}

/** The module specifiers a source VALUE-imports (type-only imports are erased). */
function valueImports(source: string): string[] {
  const specifiers: string[] = []
  const staticForm =
    /(?:^|[\n;])\s*(import|export)\s+(type\s+)?([^'";]*?)\s+from\s*['"]([^'"]+)['"]/g
  for (const match of source.matchAll(staticForm)) {
    if (match[2] === undefined) specifiers.push(match[4] as string)
  }
  for (const match of source.matchAll(/(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g)) {
    specifiers.push(match[1] as string)
  }
  for (const match of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.push(match[1] as string)
  }
  return specifiers
}

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2))
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix
    if (SOURCE_FILE.test(candidate) && existsSync(candidate)) return candidate
  }
  return null
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .filter((entry) => !TEST_FILE.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

const sourceCache = new Map<string, string>()
function read(file: string): string {
  const cached = sourceCache.get(file)
  if (cached !== undefined) return cached
  const source = readFileSync(file, 'utf8')
  sourceCache.set(file, source)
  return source
}

interface Walk {
  /** Every module a client bundle pulls in, by value import, from the start file. */
  readonly bundled: ReadonlySet<string>
  /** 'use server' modules where the walk stopped (server references). */
  readonly serverReferences: ReadonlySet<string>
}

function walkFrom(start: string): Walk {
  const bundled = new Set<string>()
  const serverReferences = new Set<string>()
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (bundled.has(file) || serverReferences.has(file)) continue
    const source = read(file)
    if (file !== start && hasDirective(source, 'use server')) {
      serverReferences.add(file)
      continue
    }
    bundled.add(file)
    for (const specifier of valueImports(source)) {
      const resolved = resolveSpecifier(file, specifier)
      if (resolved !== null) queue.push(resolved)
    }
  }
  return { bundled, serverReferences }
}

const relative = (file: string): string => path.relative(ROOT, file)
const isCore = (file: string): boolean => file.startsWith(CORE_DIR + path.sep)

const allFiles = sourceFiles(SRC)
const coreFiles = sourceFiles(CORE_DIR)
const clientFiles = allFiles.filter((file) => hasDirective(read(file), 'use client'))
const serverActionFiles = allFiles.filter((file) => hasDirective(read(file), 'use server'))

describe('src/server/core boundary', () => {
  it('the scan is not vacuous', () => {
    expect(coreFiles.length).toBeGreaterThan(0)
    expect(clientFiles.length).toBeGreaterThan(0)
    expect(serverActionFiles.length).toBeGreaterThan(0)
  })

  it('no core file is a server-action module', () => {
    const offending = coreFiles.filter((file) => hasDirective(read(file), 'use server'))
    expect(offending.map(relative)).toEqual([])
  })

  it('no core file reads a session or the Google services: identity is the parameter', () => {
    const forbidden = /['"]@\/(?:auth|server\/services(?:\/[^'"]*)?)['"]/
    const offending = coreFiles.filter((file) =>
      valueImports(read(file)).some((s) => forbidden.test(`'${s}'`)),
    )
    expect(offending.map(relative)).toEqual([])
  })

  it('no client module reaches src/server/core through value imports', () => {
    const offending = clientFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter(isCore)
        .map((core) => `${relative(file)} -> ${relative(core)}`),
    )
    expect(offending).toEqual([])
  })

  it('the walk crosses files and stops at server actions (the client calls the wrappers)', () => {
    const reachedActions = new Set(
      clientFiles.flatMap((file) => [...walkFrom(file).serverReferences]),
    )
    expect([...reachedActions].map(relative)).toEqual(
      expect.arrayContaining(['src/server/actions/events.ts', 'src/server/actions/series.ts']),
    )
  })

  it('no server-action export takes a caller-supplied userId', () => {
    const offending = serverActionFiles.filter((file) => USER_ID_EXPORT.test(read(file)))
    expect(offending.map(relative)).toEqual([])
  })
})

describe('the scan helpers', () => {
  it.each([
    ["'use client'\nimport x from 'y'", 'use client'],
    ["﻿'use client'\n", 'use client'],
    ['// a note\n/* more */\n"use server"\n', 'use server'],
  ] as const)('hasDirective finds %j', (source, directive) => {
    expect(hasDirective(source, directive)).toBe(true)
  })

  it.each([
    ["import x from 'y'\n'use client'\n", 'use client'],
    ["// Plain module: deliberately NO 'use server' directive.\nimport x from 'y'\n", 'use server'],
    ["/* not 'use client' */\nimport x from 'y'\n", 'use client'],
  ] as const)('hasDirective ignores %j (not the opening statement)', (source, directive) => {
    expect(hasDirective(source, directive)).toBe(false)
  })

  it('valueImports reads static, multi-line, re-export, side-effect and dynamic forms', () => {
    const source = [
      "import { a } from '@/server/core/events'",
      'import {\n  b,\n  c,\n} from "./series"',
      "export { d } from '@/lib/d'",
      "import '@/lib/side-effect'",
      "const m = await import('@/server/core/lazy')",
    ].join('\n')
    expect(valueImports(source)).toEqual([
      '@/server/core/events',
      './series',
      '@/lib/d',
      '@/lib/side-effect',
      '@/server/core/lazy',
    ])
  })

  it('valueImports skips type-only imports and re-exports', () => {
    const source = [
      "import type { EventRow } from '@/server/core/events'",
      "export type { SeriesRow } from '@/server/core/series'",
    ].join('\n')
    expect(valueImports(source)).toEqual([])
  })

  it('the userId-export pattern catches both function forms', () => {
    expect(USER_ID_EXPORT.test('export async function f(userId: string) {}')).toBe(true)
    expect(USER_ID_EXPORT.test('export const f = async (userId: string) => {}')).toBe(true)
    expect(USER_ID_EXPORT.test('export async function f({ userId }: X) {}')).toBe(true)
    expect(USER_ID_EXPORT.test('export async function f(input: unknown) {}')).toBe(false)
  })
})
