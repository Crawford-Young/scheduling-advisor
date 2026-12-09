import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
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
/** The MCP server and its tools: they hand the core a userId, so the same wall applies. */
const MCP_DIR = path.join(SRC, 'server', 'mcp')

const SOURCE_FILE = /\.tsx?$/
const TEST_FILE = /\.test\.tsx?$/
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const
/** A TypeScript source may name its sibling by the file it compiles to. */
const JS_EXTENSION = /\.(?:m?js|jsx)$/
/** Stands for the part of a dynamic import's specifier that is not literal text. */
const WILDCARD = '*'
const CORE_SPECIFIER = /^@\/server\/core(?:\/|$)/
/** The core's client-facing names: the userId-parameter functions. */
const CORE_FUNCTION = /For$/
const USER_ID = /\buserId\b/

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
}

/**
 * True when the given directive is in `source`'s directive prologue: the run
 * of string-literal statements that opens the file (after a BOM and comments).
 * A directive counts wherever it sits in that run, so `'use strict'` above
 * `'use server'` does not hide it.
 */
function hasDirective(source: string, directive: 'use client' | 'use server'): boolean {
  return prologueOf(source).includes(directive)
}

// The walk asks about the same source once per client file that reaches it.
const prologueCache = new Map<string, readonly string[]>()
function prologueOf(source: string): readonly string[] {
  const cached = prologueCache.get(source)
  if (cached !== undefined) return cached
  const directives: string[] = []
  for (const statement of parse('module.ts', source).statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    directives.push(statement.expression.text)
  }
  prologueCache.set(source, directives)
  return directives
}

function descendants(node: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = []
  const visit = (child: ts.Node): void => {
    nodes.push(child)
    child.forEachChild(visit)
  }
  node.forEachChild(visit)
  return nodes
}

/**
 * The specifier of a dynamic `import(...)` or `require(...)`, else null. A
 * part that is not literal text (a `${...}` or a whole variable) reads as `*`.
 */
function dynamicSpecifier(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null
  const callee = node.expression
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword
  if (!isImport && !(ts.isIdentifier(callee) && callee.text === 'require')) return null
  const argument = node.arguments[0]
  if (argument === undefined) return null
  if (ts.isStringLiteralLike(argument)) return argument.text
  if (!ts.isTemplateExpression(argument)) return WILDCARD
  return argument.head.text + argument.templateSpans.map((s) => WILDCARD + s.literal.text).join('')
}

/** The specifier of a static import or re-export that survives compilation, else null. */
function staticSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node)) {
    return node.importClause?.isTypeOnly === true ? null : moduleText(node.moduleSpecifier)
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
    return node.isTypeOnly ? null : moduleText(node.moduleSpecifier)
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.isTypeOnly ? null : moduleText(node.moduleReference.expression)
  }
  return null
}

function moduleText(specifier: ts.Expression): string | null {
  return ts.isStringLiteralLike(specifier) ? specifier.text : null
}

/**
 * The module specifiers a source VALUE-imports, in source order (type-only
 * imports are erased). Read from the syntax tree, so text in a comment or a
 * string is never an import.
 */
function valueImports(source: string, file = 'module.ts'): string[] {
  return descendants(parse(file, source)).flatMap((node) => {
    const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
    return specifier === null ? [] : [specifier]
  })
}

/** True for a dynamic import whose target the scan cannot narrow at all. */
const isOpaque = (specifier: string): boolean => specifier.startsWith(WILDCARD)

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The source files a specifier can load. One file for a plain specifier; for
 * an interpolated template (`*`), every file the bundler would include for it.
 */
function resolveSpecifier(fromFile: string, specifier: string): string[] {
  let base: string
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2))
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier)
  else return []
  if (base.includes(WILDCARD)) {
    // A template may end in `.js` and still name a `.ts` file, as a plain specifier can.
    const shape = base.replace(JS_EXTENSION, '').split(WILDCARD).map(escapeRegExp).join('.*')
    const pattern = new RegExp(`^${shape}(?:\\.tsx?|/index\\.tsx?)?$`)
    return allFiles.filter((file) => pattern.test(file))
  }
  const candidates = RESOLVE_SUFFIXES.map((suffix) => base + suffix)
  if (JS_EXTENSION.test(base)) {
    const stem = base.replace(JS_EXTENSION, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`)
  }
  const found = candidates.find((file) => SOURCE_FILE.test(file) && existsSync(file))
  return found === undefined ? [] : [found]
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind)
}

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction

/** Why an exported function is not a safe endpoint. */
function exportedFunctionViolations(name: string, fn: FunctionNode): string[] {
  const found: string[] = []
  if (!hasModifier(fn, ts.SyntaxKind.AsyncKeyword)) found.push(`${name} is not async`)
  for (const parameter of fn.parameters) {
    if (parameter.dotDotDotToken !== undefined) {
      found.push(`${name} takes a rest parameter, which can carry an id by position`)
    }
    // The whole parameter, its type included: `userId`, `{ userId }`,
    // `input: { userId: string }` and any of them in a later position.
    if (USER_ID.test(parameter.getText())) found.push(`${name} takes a caller-supplied userId`)
  }
  return found
}

/** Why one exported top-level statement is not an inline async function. */
function exportViolations(statement: ts.Statement): string[] {
  if (ts.isExportDeclaration(statement)) {
    return statement.isTypeOnly ? [] : [`export list or re-export: ${statement.getText()}`]
  }
  if (ts.isExportAssignment(statement)) {
    return [`default export of an expression: ${statement.getText()}`]
  }
  if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return []
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return []
  if (ts.isFunctionDeclaration(statement)) {
    return exportedFunctionViolations(statement.name?.text ?? 'default', statement)
  }
  if (!ts.isVariableStatement(statement)) {
    return [`an export that is not an async function: ${statement.getText()}`]
  }
  return statement.declarationList.declarations.flatMap((declaration) => {
    const name = declaration.name.getText()
    const value = declaration.initializer
    if (value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
      return exportedFunctionViolations(name, value)
    }
    // An alias (`= createEventFor`) or a wrapper call would export a function
    // whose parameters this scan never sees.
    return [`${name} is not an inline async function`]
  })
}

interface CoreImports {
  readonly violations: readonly string[]
  /** The `*For` names imported by value: the only way in to the core. */
  readonly functions: ReadonlySet<string>
}

function coreImports(
  tree: ts.SourceFile,
  targetsCore: (specifier: string) => boolean,
): CoreImports {
  const violations: string[] = []
  const functions = new Set<string>()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isImportEqualsDeclaration(statement)) continue
    const specifier = staticSpecifier(statement)
    if (specifier === null || !targetsCore(specifier)) continue
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
    const named = clause?.namedBindings
    if (clause === undefined || clause.name !== undefined || !named || !ts.isNamedImports(named)) {
      violations.push(`the core is imported other than by name: ${statement.getText()}`)
      continue
    }
    for (const element of named.elements) {
      if (element.isTypeOnly) continue
      const imported = (element.propertyName ?? element.name).text
      if (element.propertyName !== undefined || !CORE_FUNCTION.test(imported)) {
        violations.push(`the core import ${element.getText()} is not a plain *For function`)
      } else functions.add(imported)
    }
  }
  return { violations, functions }
}

/**
 * Why a 'use server' source breaks the boundary; empty when it does not. Every
 * export of such a file is a client-callable POST endpoint, so each one must
 * be an inline async function this scan can read, with no userId among its
 * parameters, and the core may be used only by calling its `*For` functions.
 */
function serverActionViolations(file: string, source: string): string[] {
  const tree = parse(file, source)
  const targetsCore = (specifier: string): boolean =>
    CORE_SPECIFIER.test(specifier) || resolveSpecifier(file, specifier).some(isCore)
  const imports = coreImports(tree, targetsCore)
  const found = [...tree.statements.flatMap(exportViolations), ...imports.violations]
  for (const node of descendants(tree)) {
    const dynamic = dynamicSpecifier(node)
    if (dynamic !== null && (isOpaque(dynamic) || targetsCore(dynamic))) {
      found.push(`a dynamic import that may load the core: ${node.getText()}`)
    }
    if (!ts.isIdentifier(node) || !imports.functions.has(node.text)) continue
    const parent = node.parent
    if (ts.isImportSpecifier(parent)) continue
    if (ts.isCallExpression(parent) && parent.expression === node) continue
    found.push(`${node.text} is used without being called: ${parent.getText()}`)
  }
  return found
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

/** Each file is parsed once, however many client modules reach it. */
const importCache = new Map<string, readonly string[]>()
function importsOf(file: string): readonly string[] {
  const cached = importCache.get(file)
  if (cached !== undefined) return cached
  const specifiers = valueImports(read(file), file)
  importCache.set(file, specifiers)
  return specifiers
}

interface Walk {
  /** Every module a client bundle pulls in, by value import, from the start file. */
  readonly bundled: ReadonlySet<string>
  /** 'use server' modules where the walk stopped (server references). */
  readonly serverReferences: ReadonlySet<string>
  /** Dynamic imports the walk cannot follow: `file: specifier`. */
  readonly opaque: readonly string[]
}

function walkFrom(start: string): Walk {
  const bundled = new Set<string>()
  const serverReferences = new Set<string>()
  const opaque: string[] = []
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (bundled.has(file) || serverReferences.has(file)) continue
    if (file !== start && hasDirective(read(file), 'use server')) {
      serverReferences.add(file)
      continue
    }
    bundled.add(file)
    for (const specifier of importsOf(file)) {
      if (isOpaque(specifier)) opaque.push(`${relative(file)}: ${specifier}`)
      queue.push(...resolveSpecifier(file, specifier))
    }
  }
  return { bundled, serverReferences, opaque }
}

const relative = (file: string): string => path.relative(ROOT, file)
const isCore = (file: string): boolean => file.startsWith(CORE_DIR + path.sep)
const isMcp = (file: string): boolean => file.startsWith(MCP_DIR + path.sep)
/** A session read or the Google services: neither belongs where identity is a parameter. */
const SESSION_OR_GOOGLE = /^@\/(?:auth|server\/services(?:\/.*)?)$/

const allFiles = sourceFiles(SRC)
const coreFiles = sourceFiles(CORE_DIR)
const mcpFiles = existsSync(MCP_DIR) ? sourceFiles(MCP_DIR) : []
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
      importsOf(file).some((s) => forbidden.test(`'${s}'`)),
    )
    expect(offending.map(relative)).toEqual([])
  })

  it('no core file reaches the profile queries, the only cross-user reads', () => {
    expect(existsSync(PROFILE_QUERIES)).toBe(true)
    const offending = coreFiles.filter((file) => walkFrom(file).bundled.has(PROFILE_QUERIES))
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

  it('no client bundle has a dynamic import the walk cannot follow', () => {
    const offending = new Set(clientFiles.flatMap((file) => walkFrom(file).opaque))
    expect([...offending]).toEqual([])
  })

  it('the walk crosses files and stops at server actions (the client calls the wrappers)', () => {
    const reachedActions = new Set(
      clientFiles.flatMap((file) => [...walkFrom(file).serverReferences]),
    )
    expect([...reachedActions].map(relative)).toEqual(
      expect.arrayContaining([
        'src/server/actions/events.ts',
        'src/server/actions/series.ts',
        'src/server/actions/day-reflection.ts',
        'src/server/actions/day-ratings.ts',
      ]),
    )
  })

  it('every server-action file exports only inline async functions that take no userId, and uses the core only by calling its *For functions', () => {
    const offending = serverActionFiles.flatMap((file) =>
      serverActionViolations(file, read(file)).map((why) => `${relative(file)}: ${why}`),
    )
    expect(offending).toEqual([])
  })
})

// cybond-specs#37: src/server/mcp builds the MCP server for one verified
// actor and calls the core with that actor's userId. It is server-only for
// the same reason the core is: a client bundle or a server action that
// reached it could name its own actor.
describe('src/server/mcp boundary', () => {
  it('the scan is not vacuous', () => {
    expect(mcpFiles.map(relative)).toContain('src/server/mcp/server.ts')
  })

  it('no MCP file is a server-action or a client module', () => {
    const offending = mcpFiles.filter(
      (file) => hasDirective(read(file), 'use server') || hasDirective(read(file), 'use client'),
    )
    expect(offending.map(relative)).toEqual([])
  })

  it('isMcp names the files under src/server/mcp and no others', () => {
    expect(isMcp(MCP_SERVER)).toBe(true)
    expect(mcpFiles.every(isMcp)).toBe(true)
    expect(isMcp(path.join(CORE_DIR, 'events.ts'))).toBe(false)
    expect(isMcp(MCP_DIR)).toBe(false)
    expect(isMcp(`${MCP_DIR}-other${path.sep}server.ts`)).toBe(false)
  })

  it('no MCP file reaches a session read or the Google services, however far down: identity is the actor', () => {
    expect(AUTH_FILES.some((file) => existsSync(file))).toBe(true)
    expect(existsSync(SERVICES_DIR)).toBe(true)
    const offending = mcpFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter((reached) => AUTH_FILES.includes(reached) || isService(reached))
        .map((reached) => `${relative(file)} -> ${relative(reached)}`),
    )
    expect(offending).toEqual([])
  })

  it('no MCP file reaches a server action, which would read a session', () => {
    const offending = mcpFiles.flatMap((file) =>
      [...walkFrom(file).serverReferences].map(
        (action) => `${relative(file)} -> ${relative(action)}`,
      ),
    )
    expect(offending).toEqual([])
  })

  it('no MCP file reaches the profile queries, the only cross-user reads', () => {
    const offending = mcpFiles.filter((file) => walkFrom(file).bundled.has(PROFILE_QUERIES))
    expect(offending.map(relative)).toEqual([])
  })

  it('no client module reaches src/server/mcp through value imports', () => {
    const offending = clientFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter(isMcp)
        .map((mcp) => `${relative(file)} -> ${relative(mcp)}`),
    )
    expect(offending).toEqual([])
  })

  it('no server-action file reaches src/server/mcp, however far down: an action could name its own actor', () => {
    const offending = serverActionFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter(isMcp)
        .map((mcp) => `${relative(file)} -> ${relative(mcp)}`),
    )
    expect(offending).toEqual([])
  })
})

const PROFILE_QUERIES = path.join(SRC, 'server', 'queries', 'profile.ts')
const MCP_SERVER = path.join(MCP_DIR, 'server.ts')
const SERVICES_DIR = path.join(SRC, 'server', 'services')
const isService = (file: string): boolean => file.startsWith(SERVICES_DIR + path.sep)
/** Every file `@/auth` could name. */
const AUTH_FILES = resolveSpecifier(MCP_SERVER, '@/auth')
const ACTION_FIXTURE = path.join(SRC, 'server', 'actions', 'fixture.ts')
const CLIENT_FIXTURE = path.join(SRC, 'components', 'fixture.tsx')
const CORE_EVENTS = path.join(CORE_DIR, 'events.ts')
const IMPORT_FOR = "import { createEventFor } from '@/server/core/events'"

/** Walks a client module that exists only in this test. */
function walkFixture(source: string): Walk {
  sourceCache.set(CLIENT_FIXTURE, `'use client'\n${source}`)
  try {
    return walkFrom(CLIENT_FIXTURE)
  } finally {
    sourceCache.delete(CLIENT_FIXTURE)
    importCache.delete(CLIENT_FIXTURE)
  }
}

describe('the scan helpers', () => {
  it.each([
    ["'use client'\nimport x from 'y'", 'use client'],
    ["﻿'use client'\n", 'use client'],
    ['// a note\n/* more */\n"use server"\n', 'use server'],
    ["'use strict'\n'use server'\nexport async function f() {}\n", 'use server'],
    ["'use strict';\n// a note\n'use client';\n", 'use client'],
  ] as const)('hasDirective finds %j', (source, directive) => {
    expect(hasDirective(source, directive)).toBe(true)
  })

  it.each([
    ["import x from 'y'\n'use client'\n", 'use client'],
    ["// Plain module: deliberately NO 'use server' directive.\nimport x from 'y'\n", 'use server'],
    ["/* not 'use client' */\nimport x from 'y'\n", 'use client'],
    ["'use strict'\nconst x = 1\n'use server'\n", 'use server'],
    ["'use strict'\n", 'use server'],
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

  it('valueImports reads template-literal dynamic imports, require and export-star', () => {
    const source = [
      'const a = await import(`@/server/core/events`)',
      'const b = await import(`@/server/core/${name}`)',
      "const c = require('@/lib/c')",
      "export * from '@/lib/d'",
      "import e = require('@/lib/e')",
    ].join('\n')
    expect(valueImports(source)).toEqual([
      '@/server/core/events',
      '@/server/core/*',
      '@/lib/c',
      '@/lib/d',
      '@/lib/e',
    ])
  })

  it('valueImports marks a dynamic import it cannot read with a leading *', () => {
    const source = ['const a = await import(name)', 'const b = await import(`${dir}/events`)'].join(
      '\n',
    )
    expect(valueImports(source)).toEqual(['*', '*/events'])
  })

  it('valueImports ignores import-like text in comments and strings', () => {
    const source = [
      "// import { a } from '@/server/core/events'",
      'const text = "import { b } from \'@/server/core/series\'"',
    ].join('\n')
    expect(valueImports(source)).toEqual([])
  })

  it('resolveSpecifier follows alias, relative, index-less and .js specifiers', () => {
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/events')).toEqual([CORE_EVENTS])
    expect(resolveSpecifier(ACTION_FIXTURE, '../core/events')).toEqual([CORE_EVENTS])
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/events.js')).toEqual([CORE_EVENTS])
    expect(resolveSpecifier(ACTION_FIXTURE, '../core/events.js')).toEqual([CORE_EVENTS])
    expect(resolveSpecifier(CLIENT_FIXTURE, 'react')).toEqual([])
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/no-such-module')).toEqual([])
  })

  it('resolveSpecifier expands an interpolated template to every file it can name', () => {
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/*').sort()).toEqual(
      [...coreFiles].sort(),
    )
    expect(resolveSpecifier(ACTION_FIXTURE, '../core/ev*')).toEqual([CORE_EVENTS])
  })

  it('resolveSpecifier expands an interpolated template that ends in .js', () => {
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/*.js').sort()).toEqual(
      [...coreFiles].sort(),
    )
    expect(resolveSpecifier(ACTION_FIXTURE, '../core/ev*.js')).toEqual([CORE_EVENTS])
    expect(resolveSpecifier(CLIENT_FIXTURE, '@/server/core/*.mjs').sort()).toEqual(
      [...coreFiles].sort(),
    )
    expect(walkFixture('const m = await import(`@/server/core/${name}.js`)').bundled).toContain(
      CORE_EVENTS,
    )
  })

  it.each([
    ['a .js specifier', "import { createEventFor } from '@/server/core/events.js'"],
    ['a relative .js specifier', "import { createEventFor } from '../server/core/events.js'"],
    [
      'a template-literal dynamic import',
      'export const load = () => import(`@/server/core/events`)',
    ],
    [
      'an interpolated template-literal dynamic import',
      'export const load = (name: string) => import(`@/server/core/${name}`)',
    ],
    ['a require call', "const core = require('@/server/core/events')"],
    ['an export-star', "export * from '@/server/core/events'"],
  ])('the walk reaches the core through %s', (_name, source) => {
    expect([...walkFixture(source).bundled]).toContain(CORE_EVENTS)
  })

  it('the walk does not reach the core through a type import or a server action', () => {
    const walk = walkFixture(
      [
        "import type { EventRow } from '@/server/core/events'",
        "import { createEvent } from '@/server/actions/events'",
      ].join('\n'),
    )
    expect([...walk.bundled].filter(isCore)).toEqual([])
    expect([...walk.serverReferences].map(relative)).toEqual(['src/server/actions/events.ts'])
  })

  it.each([
    ['a static import', "import { createMcpServer } from '@/server/mcp/server'"],
    ['a dynamic import', "export const load = () => import('@/server/mcp/server')"],
    [
      'an interpolated dynamic import',
      'export const load = (name: string) => import(`@/server/mcp/${name}`)',
    ],
  ])('the walk reaches the MCP server through %s', (_name, source) => {
    expect([...walkFixture(source).bundled]).toContain(MCP_SERVER)
  })

  it('the walk does not reach the MCP server through a type import', () => {
    const walk = walkFixture("import type { McpActor } from '@/server/mcp/actor'")
    expect([...walk.bundled].filter(isMcp)).toEqual([])
  })

  it.each(['@/auth', '@/server/services', '@/server/services/google-calendar'])(
    'the session-or-Google check refuses %s',
    (specifier) => {
      expect(SESSION_OR_GOOGLE.test(specifier)).toBe(true)
    },
  )

  it.each(['@/authz', '@/server/core/reads', '@/lib/auth-helpers'])(
    'the session-or-Google check allows %s',
    (specifier) => {
      expect(SESSION_OR_GOOGLE.test(specifier)).toBe(false)
    },
  )

  it('the walk reaches the profile queries from a module that imports them', () => {
    const walk = walkFixture("import { escapeLikePattern } from '@/server/queries/profile'")
    expect([...walk.bundled]).toContain(PROFILE_QUERIES)
  })

  it('the walk reports a dynamic import it cannot follow', () => {
    expect(walkFixture('export const load = (name: string) => import(name)').opaque).toEqual([
      'src/components/fixture.tsx: *',
    ])
  })
})

describe('the server-action rules', () => {
  it.each([
    ['a userId first parameter', 'export async function f(userId: string) {}'],
    ['a userId first parameter (arrow)', 'export const f = async (userId: string) => {}'],
    ['a destructured userId', 'export async function f({ userId }: X) {}'],
    ['a userId in a later parameter', 'export async function f(input: unknown, userId: string) {}'],
    [
      'a userId in a later parameter (arrow)',
      'export const f = async (input: unknown, { userId }: X) => {}',
    ],
    [
      'a userId inside an object parameter',
      'export async function f(input: { userId: string }) {}',
    ],
    ['a nested destructured userId', 'export async function f({ who: { userId } }: X) {}'],
    ['a renamed destructured userId', 'export async function f({ userId: id }: X) {}'],
    ['a userId in a function expression', 'export const f = async function (userId: string) {}'],
    ['a rest parameter', 'export async function f(...args: [string, unknown]) {}'],
    ['a re-export', "export { createEventFor } from '@/server/core/events'"],
    ['a renamed re-export', "export { createEventFor as createEvent } from '@/server/core/events'"],
    ['an export-star', "export * from '@/server/core/events'"],
    ['an export list', `${IMPORT_FOR}\nexport { createEventFor }`],
    ['an alias export', `${IMPORT_FOR}\nexport const createEvent = createEventFor`],
    ['a wrapped export', 'export const f = wrap(async (input: unknown) => {})'],
    ['a default export of an expression', `${IMPORT_FOR}\nexport default createEventFor`],
    ['an export that is not async', 'export function f(input: unknown) {}'],
    ['an arrow export that is not async', 'export const f = (input: unknown) => {}'],
    ['an exported class', 'export class Leak {}'],
    ['a namespace import of the core', "import * as core from '@/server/core/events'"],
    ['a default import of the core', "import core from '@/server/core/events'"],
    ['a renamed core import', "import { createEventFor as make } from '@/server/core/events'"],
    ['a core import that is not a *For function', "import { helper } from '@/server/core/events'"],
    ['a relative core import', "import { helper } from '../core/events'"],
    ['a side-effect core import', "import '@/server/core/events'"],
    ['a dynamic core import', "const core = await import('@/server/core/events')"],
    ['a template dynamic core import', 'const core = await import(`@/server/core/${name}`)'],
    ['a dynamic import that cannot be read', 'const core = await import(name)'],
    ['a core function used without calling it', `${IMPORT_FOR}\nconst alias = createEventFor`],
    [
      'a core function passed along',
      `${IMPORT_FOR}\nexport async function f(input: unknown) {\n  return run(createEventFor, input)\n}`,
    ],
  ])('refuses %s', (_name, source) => {
    expect(serverActionViolations(ACTION_FIXTURE, `'use server'\n${source}`)).not.toEqual([])
  })

  it.each([
    [
      'a thin wrapper',
      [
        "import { createEventFor, type EventResult } from '@/server/core/events'",
        "import type { EventRow } from '@/server/core/events'",
        "import { sessionUserId } from '@/server/session-user'",
        'export type { EventRow }',
        'export async function createEvent(input: unknown): Promise<EventResult> {',
        '  const userId = await sessionUserId()',
        "  if (typeof userId !== 'string') return userId",
        '  return createEventFor(userId, input)',
        '}',
      ].join('\n'),
    ],
    ['an async arrow', 'export const f = async (input: unknown) => {}'],
    ['an async function expression', 'export const f = async function (input: unknown) {}'],
    ['a default async function', 'export default async function f(input: unknown) {}'],
    ['a userId that is not a parameter', 'async function g(userId: string) {}\nconst userId = 1'],
    ['another dynamic import', "export async function f() {\n  await import('@/lib/logger')\n}"],
  ])('allows %s', (_name, source) => {
    expect(serverActionViolations(ACTION_FIXTURE, `'use server'\n${source}`)).toEqual([])
  })
})

// The fixed rule (docs/agents/mcp-core.md): an MCP tool never sets, clears or
// overrides the fixed flag, and never moves, changes or deletes a fixed event.
// So no MCP file may hand a core call a `fixed` or `allowFixed` key, and every
// core write that takes options must be called with `{ unlessFixed: true }`,
// which puts the fixed check in the write's own WHERE. Both are read from the
// syntax tree: `EVENT_OUTPUT` in tool.ts has a `fixed` OUTPUT key, and comments
// name both words.
const MCP_FIXTURE = path.join(MCP_DIR, 'fixture.ts')
const MCP_TOOL = path.join(MCP_DIR, 'tool.ts')
const MCP_WRITE_TOOLS = path.join(MCP_DIR, 'write-tools.ts')
const CORE_WRITE_IMPORTS = [
  "import { saveDayCheckInFor } from '@/server/core/check-ins'",
  "import { createEventFor, deleteEventFor, updateEventFor } from '@/server/core/events'",
  "import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'",
].join('\n')
const UNLESS = '{ unlessFixed: true }'

function fixedKeys(source: string): string[] {
  return fixedKeyViolations(MCP_FIXTURE, `${CORE_WRITE_IMPORTS}\n${source}`)
}
function unguarded(source: string): string[] {
  return unguardedWriteViolations(MCP_FIXTURE, `${CORE_WRITE_IMPORTS}\n${source}`)
}
function attended(source: string): string[] {
  return attendedSaveViolations(MCP_FIXTURE, `${CORE_WRITE_IMPORTS}\n${source}`)
}

/** The keys that set, clear or override the fixed flag in a core input. */
const FIXED_KEYS: ReadonlySet<string> = new Set(['fixed', 'allowFixed'])
/** The option that puts the fixed check in a core write's own WHERE. */
const GUARD_KEY = 'unlessFixed'
const WRITE_OPTIONS_TYPE = 'WriteOptions'
/** The option that holds a check-in save to the rules for a caller with no person at the screen. */
const UNATTENDED_KEY = 'unattended'
const CHECK_IN_OPTIONS_TYPE = 'CheckInOptions'
const OPTIONS_PARAMETER = 'options'

const treeCache = new Map<string, ts.SourceFile>()
function treeOf(file: string): ts.SourceFile {
  const cached = treeCache.get(file)
  if (cached !== undefined) return cached
  const tree = parse(file, read(file))
  treeCache.set(file, tree)
  return tree
}

function targetsCore(tree: ts.SourceFile, specifier: string): boolean {
  return CORE_SPECIFIER.test(specifier) || resolveSpecifier(tree.fileName, specifier).some(isCore)
}

interface CoreNames {
  /** Every value the file imports from the core: the name it uses, then the core's own. */
  readonly names: ReadonlyMap<string, string>
  /** Core imports the scan cannot follow by name. */
  readonly violations: readonly string[]
}

function coreNames(tree: ts.SourceFile): CoreNames {
  const names = new Map<string, string>()
  const violations: string[] = []
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const specifier = staticSpecifier(statement)
    if (specifier === null || !targetsCore(tree, specifier)) continue
    const clause = statement.importClause
    const named = clause?.namedBindings
    if (clause === undefined || clause.name !== undefined || !named || !ts.isNamedImports(named)) {
      violations.push(`the core is imported other than by name: ${statement.getText()}`)
      continue
    }
    for (const element of named.elements) {
      if (element.isTypeOnly) continue
      names.set(element.name.text, (element.propertyName ?? element.name).text)
    }
  }
  return { names, violations }
}

/** The core values a source calls directly, by the core's own names. */
function coreCalls(file: string, source: string): string[] {
  const tree = parse(file, source)
  const { names } = coreNames(tree)
  return descendants(tree).flatMap((node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return []
    const name = names.get(node.expression.text)
    return name === undefined ? [] : [name]
  })
}

/**
 * The key an object-literal member sets. `*` for a key computed from
 * something that is not literal text; null for a spread, which sets no key of
 * its own (what it spreads is followed by name).
 */
function memberKey(member: ts.ObjectLiteralElementLike): string | null {
  if (ts.isSpreadAssignment(member)) return null
  const name = member.name
  if (!ts.isComputedPropertyName(name)) return name.text
  return ts.isStringLiteralLike(name.expression) ? name.expression.text : WILDCARD
}

function bindsName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name
  return binding.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindsName(element.name, name),
  )
}

/**
 * What a name can stand for in `tree`: every initializer of a variable of
 * that name, every function declared under it, and the same again in the MCP
 * file it is imported from. By name alone, without scopes, so it finds more
 * than the one declaration in reach: the scan errs toward reading too much.
 */
function declarationsOf(tree: ts.SourceFile, name: string): ts.Node[] {
  return descendants(tree).flatMap((node): ts.Node[] => {
    if (ts.isVariableDeclaration(node) && bindsName(node.name, name)) {
      return node.initializer === undefined ? [] : [node.initializer]
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) return [node]
    if (ts.isImportSpecifier(node) && node.name.text === name && !node.isTypeOnly) {
      const specifier = staticSpecifier(node.parent.parent.parent)
      const imported = (node.propertyName ?? node.name).text
      return resolveSpecifier(tree.fileName, specifier ?? '')
        .filter(isMcp)
        .flatMap((file) => declarationsOf(treeOf(file), imported))
    }
    return []
  })
}

/** True for an identifier that only names a member (`x.name`, `{ name: 1 }`), not a value. */
function isMemberName(node: ts.Identifier): boolean {
  const parent = node.parent
  return (
    (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === node
  )
}

/** `root`, everything under it and everything the names it uses stand for, however far down. */
function reach(root: ts.Node, seen = new Set<ts.Node>()): ts.Node[] {
  if (seen.has(root)) return []
  seen.add(root)
  const nodes = [root, ...descendants(root)]
  const tree = root.getSourceFile()
  const named = nodes.flatMap((node) =>
    ts.isIdentifier(node) && !isMemberName(node)
      ? declarationsOf(tree, node.text).flatMap((declared) => reach(declared, seen))
      : [],
  )
  return [...nodes, ...named]
}

/** True for `x.fixed = ...` and `x['allowFixed'] = ...`, and the same for the guard option. */
function isFlagAssignment(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false
  const { kind } = node.operatorToken
  if (kind < ts.SyntaxKind.FirstAssignment || kind > ts.SyntaxKind.LastAssignment) return false
  const target = node.left
  let key: string | null = null
  if (ts.isPropertyAccessExpression(target)) key = target.name.text
  else if (ts.isElementAccessExpression(target)) {
    key = ts.isStringLiteralLike(target.argumentExpression)
      ? target.argumentExpression.text
      : WILDCARD
  }
  return key !== null && (FIXED_KEYS.has(key) || key === GUARD_KEY || key === UNATTENDED_KEY)
}

/**
 * Why an MCP source could set, clear or override the fixed flag; empty when
 * it cannot. Every object-literal key in an argument of a core call is read,
 * and so is everything the argument's names stand for (a constant, a local
 * function, an export of another MCP file). A core `*For` function must be
 * called by its own imported name, so no call escapes the scan.
 */
function fixedKeyViolations(file: string, source: string): string[] {
  const tree = parse(file, source)
  const core = coreNames(tree)
  const found = [...core.violations]
  for (const node of descendants(tree)) {
    const dynamic = dynamicSpecifier(node)
    if (dynamic !== null && (isOpaque(dynamic) || targetsCore(tree, dynamic))) {
      found.push(`a dynamic import that may load the core: ${node.getText()}`)
    }
    if (isFlagAssignment(node)) found.push(`a fixed flag is assigned: ${node.getText()}`)
    if (!ts.isIdentifier(node) || ts.isImportSpecifier(node.parent)) continue
    const coreName = core.names.get(node.text)
    if (coreName === undefined || isMemberName(node)) continue
    const parent = node.parent
    if (!ts.isCallExpression(parent) || parent.expression !== node) {
      if (CORE_FUNCTION.test(coreName)) {
        found.push(`${node.text} is used without being called: ${parent.getText()}`)
      }
      continue
    }
    for (const reached of parent.arguments.flatMap((argument) => reach(argument))) {
      if (!ts.isObjectLiteralElementLike(reached)) continue
      const key = memberKey(reached)
      if (key !== null && (FIXED_KEYS.has(key) || key === WILDCARD)) {
        found.push(`${node.text} is handed the key ${key}: ${reached.getText()}`)
      }
    }
  }
  return found
}

/** The exported core functions with a parameter `takes` accepts, each with that parameter's place. */
function coreFunctionsTaking(
  takes: (parameter: ts.ParameterDeclaration) => boolean,
): Map<string, number> {
  const found = new Map<string, number>()
  for (const file of coreFiles) {
    for (const statement of treeOf(file).statements) {
      if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue
      if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue
      const index = statement.parameters.findIndex(takes)
      if (index >= 0) found.set(statement.name.text, index)
    }
  }
  return found
}

/**
 * The exported core functions that take write options, each with the place
 * of that parameter: the writes that can carry the fixed check themselves.
 */
function guardedCoreWrites(): Map<string, number> {
  return coreFunctionsTaking(
    (parameter) =>
      parameter.name.getText() === OPTIONS_PARAMETER ||
      parameter.type?.getText() === WRITE_OPTIONS_TYPE,
  )
}

/** The exported core functions that take check-in options, each with the place of that parameter. */
function unattendedCoreSaves(): Map<string, number> {
  return coreFunctionsTaking((parameter) => parameter.type?.getText() === CHECK_IN_OPTIONS_TYPE)
}

/** The object literal an options argument is: written in place, or the one `const` it names. */
function optionsLiteral(
  tree: ts.SourceFile,
  argument: ts.Expression | undefined,
): ts.ObjectLiteralExpression | null {
  if (argument === undefined) return null
  if (ts.isObjectLiteralExpression(argument)) return argument
  if (!ts.isIdentifier(argument)) return null
  const declared = descendants(tree)
    .filter(ts.isVariableDeclaration)
    .filter((declaration) => bindsName(declaration.name, argument.text))
  const [only] = declared
  if (declared.length !== 1 || only === undefined) return null
  if ((only.parent.flags & ts.NodeFlags.Const) === 0) return null
  const { initializer } = only
  return initializer !== undefined && ts.isObjectLiteralExpression(initializer) ? initializer : null
}

/** True when the argument is, for certain, an object whose `key` is the literal `true`. */
function setsOption(
  tree: ts.SourceFile,
  argument: ts.Expression | undefined,
  key: string,
): boolean {
  const options = optionsLiteral(tree, argument)
  if (options === null || options.properties.some(ts.isSpreadAssignment)) return false
  const guards = options.properties.filter((member) => memberKey(member) === key)
  const [guard] = guards
  return (
    guards.length === 1 &&
    guard !== undefined &&
    ts.isPropertyAssignment(guard) &&
    guard.initializer.kind === ts.SyntaxKind.TrueKeyword
  )
}

/**
 * The calls in an MCP source to one of `functions` (a core function and the
 * place of its options parameter) made without `{ <key>: true }`; empty when
 * every one passes it. The option must be readable as written: in place, or
 * in one `const` object literal.
 */
function missingOptionViolations(
  file: string,
  source: string,
  functions: ReadonlyMap<string, number>,
  key: string,
): string[] {
  const tree = parse(file, source)
  const { names } = coreNames(tree)
  return descendants(tree).flatMap((node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return []
    const index = functions.get(names.get(node.expression.text) ?? '')
    if (index === undefined || setsOption(tree, node.arguments[index], key)) return []
    return [`${node.expression.text} is called without { ${key}: true }: ${node.getText()}`]
  })
}

/** The calls in an MCP source to a core write that takes options, made without `{ unlessFixed: true }`. */
function unguardedWriteViolations(file: string, source: string): string[] {
  return missingOptionViolations(file, source, guardedCoreWrites(), GUARD_KEY)
}

/** The calls in an MCP source to the check-in save made without `{ unattended: true }`. */
function attendedSaveViolations(file: string, source: string): string[] {
  return missingOptionViolations(file, source, unattendedCoreSaves(), UNATTENDED_KEY)
}

describe('the fixed rule in src/server/mcp', () => {
  it('the scan is not vacuous: it knows the core writes that take options', () => {
    expect([...guardedCoreWrites()].sort()).toEqual([
      ['deleteEventFor', 2],
      ['deleteSeriesFor', 2],
      ['updateEventFor', 2],
      ['updateSeriesOccurrencesFor', 2],
    ])
  })

  it('the scan sees every core function the MCP files call, and no new one slips in unread', () => {
    const called = new Set(mcpFiles.flatMap((file) => coreCalls(file, read(file))))
    // A new core write here needs its own look: `updateSeriesFor` and the
    // create-series functions honour `fixed` and take no `unlessFixed`.
    expect([...called].sort()).toEqual([
      'createEventFor',
      'deleteEventFor',
      'deleteSeriesFor',
      'getDayRatingsFor',
      'getEventFor',
      'getHabitsFor',
      'getScheduleFor',
      'getWriteTargetFor',
      'saveDayCheckInFor',
      'searchEventsFor',
      'setDayRatingFor',
      'toMcpEvent',
      'updateEventFor',
      'updateSeriesOccurrencesFor',
    ])
    expect(coreCalls(MCP_WRITE_TOOLS, read(MCP_WRITE_TOOLS))).toEqual(
      expect.arrayContaining([...guardedCoreWrites().keys()]),
    )
  })

  it('no MCP file hands a core call a fixed or allowFixed key', () => {
    expect(mcpFiles.flatMap((file) => fixedKeyViolations(file, read(file)))).toEqual([])
  })

  it('every core write that takes options is called with unlessFixed: true', () => {
    expect(mcpFiles.flatMap((file) => unguardedWriteViolations(file, read(file)))).toEqual([])
  })

  it('reads the fixed key in EVENT_OUTPUT as an output key, not a core argument', () => {
    const keys = descendants(parse(MCP_TOOL, read(MCP_TOOL)))
      .filter(ts.isPropertyAssignment)
      .map((member) => member.name.getText())
    expect(keys).toContain('fixed')
    expect(fixedKeyViolations(MCP_TOOL, read(MCP_TOOL))).toEqual([])
  })

  it.each([
    ['a fixed key', 'createEventFor(actor.userId, { title: input.title, fixed: true })'],
    [
      'an allowFixed key',
      `updateSeriesOccurrencesFor(actor.userId, { eventId: input.id, allowFixed: true }, ${UNLESS})`,
    ],
    ['a quoted key', "createEventFor(actor.userId, { title: input.title, 'fixed': false })"],
    ['a computed key', "createEventFor(actor.userId, { ['allowFixed']: true })"],
    ['a key the scan cannot read', 'createEventFor(actor.userId, { [name]: true })'],
    ['a shorthand key', 'const fixed = false\ncreateEventFor(actor.userId, { title, fixed })'],
    [
      'a nested key',
      `updateSeriesOccurrencesFor(actor.userId, { eventId, fields: { fixed: false } }, ${UNLESS})`,
    ],
    [
      'a key in the options argument',
      'updateEventFor(actor.userId, { id }, { unlessFixed: true, allowFixed: true })',
    ],
    [
      'a key in a constant that is spread in',
      `const EXTRA = { allowFixed: true }\nupdateSeriesOccurrencesFor(actor.userId, { eventId, ...EXTRA }, ${UNLESS})`,
    ],
    [
      'a key two constants away',
      'const A = { fixed: false }\nconst B = { ...A }\ncreateEventFor(actor.userId, B)',
    ],
    [
      'a key a local function adds',
      'function build(input: object) {\n  return { ...input, fixed: false }\n}\ncreateEventFor(actor.userId, build(input))',
    ],
    [
      'a key a local arrow adds',
      'const build = (title: string) => ({ title, fixed: false })\ncreateEventFor(actor.userId, build(input.title))',
    ],
    [
      'a key from another MCP file',
      "import { EVENT_OUTPUT } from '@/server/mcp/tool'\ncreateEventFor(actor.userId, EVENT_OUTPUT)",
    ],
    [
      'a key from another MCP file under a new name',
      "import { EVENT_OUTPUT as SHAPE } from '@/server/mcp/tool'\ncreateEventFor(actor.userId, { ...SHAPE })",
    ],
    [
      'a renamed core import',
      "import { createSeriesFor as make } from '@/server/core/series'\nmake(actor.userId, { title, fixed: true })",
    ],
    [
      'a flag assigned after the object is built',
      'const event = { title }\nevent.fixed = true\ncreateEventFor(actor.userId, event)',
    ],
    [
      'a flag assigned by a quoted name',
      "const options = {}\noptions['allowFixed'] = true\ncreateEventFor(actor.userId, options)",
    ],
    ['a core function passed along rather than called', 'run(createEventFor, input)'],
    [
      'a namespace import of the core',
      "import * as series from '@/server/core/series'\nseries.updateSeriesFor(actor.userId, { id, fixed: false })",
    ],
    [
      'a dynamic import of the core',
      "const { updateSeriesFor } = await import('@/server/core/series')\nupdateSeriesFor(actor.userId, input)",
    ],
  ])('refuses %s', (_name, source) => {
    expect(fixedKeys(source)).not.toEqual([])
  })

  it('names the call and the key it refuses', () => {
    expect(fixedKeys('createEventFor(actor.userId, { title, fixed: true })')).toEqual([
      'createEventFor is handed the key fixed: fixed: true',
    ])
  })

  it.each([
    ['a core call built key by key', 'createEventFor(actor.userId, { title: input.title })'],
    [
      'an output schema with a fixed key that no core call is handed',
      'const OUTPUT = { fixed: z.boolean() }\nexport const schema = z.strictObject(OUTPUT)\ncreateEventFor(actor.userId, { title: input.title })',
    ],
    [
      'the words in a comment or a string',
      "// never forward fixed or allowFixed\nconst RULE = '{ fixed: true, allowFixed: true }'\ncreateEventFor(actor.userId, { title: RULE })",
    ],
    [
      'reading the flag before the write',
      `const target = await getTarget(actor.userId, { id })\nif (target.data.fixed) throw new Error('fixed')\ndeleteEventFor(actor.userId, { id }, ${UNLESS})`,
    ],
    [
      'a fixed key handed to something that is not the core',
      'report({ fixed: true })\ncreateEventFor(actor.userId, { title })',
    ],
    ['a type with a fixed key', 'interface Row {\n  fixed: boolean\n}\ntype Flag = Row["fixed"]'],
    ['the unlessFixed option', `updateEventFor(actor.userId, { id, title }, ${UNLESS})`],
  ])('allows %s', (_name, source) => {
    expect(fixedKeys(source)).toEqual([])
  })

  it.each([
    ['no options at all', 'deleteEventFor(actor.userId, { id: input.id })'],
    ['empty options', 'deleteEventFor(actor.userId, { id }, {})'],
    ['unlessFixed: false', 'updateEventFor(actor.userId, { id }, { unlessFixed: false })'],
    ['unlessFixed set from a value', 'updateEventFor(actor.userId, { id }, { unlessFixed: on })'],
    ['a shorthand unlessFixed', 'updateEventFor(actor.userId, { id }, { unlessFixed })'],
    [
      'options chosen at run time',
      'deleteEventFor(actor.userId, { id }, input.force ? {} : { unlessFixed: true })',
    ],
    [
      'options with a spread that could switch the check off',
      'deleteEventFor(actor.userId, { id }, { unlessFixed: true, ...extra })',
    ],
    [
      'unlessFixed written twice',
      'deleteEventFor(actor.userId, { id }, { unlessFixed: true, unlessFixed: false })',
    ],
    ['options a function answers', 'deleteEventFor(actor.userId, { id }, options())'],
    [
      'a constant that switches the check off',
      'const OPTIONS = { unlessFixed: false }\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      'a variable that can be reassigned',
      'let options = { unlessFixed: true }\ndeleteEventFor(actor.userId, { id }, options)',
    ],
    [
      'a name declared twice',
      'const OPTIONS = { unlessFixed: true }\nfunction f() {\n  const OPTIONS = {}\n  return deleteEventFor(actor.userId, { id }, OPTIONS)\n}',
    ],
    [
      'a renamed core import',
      "import { deleteSeriesFor as remove } from '@/server/core/series'\nremove(actor.userId, { id })",
    ],
    ['arguments that are spread in', 'updateSeriesOccurrencesFor(...args)'],
  ])('refuses a guarded write with %s', (_name, source) => {
    expect(unguarded(source)).not.toEqual([])
  })

  it('refuses a constant whose unlessFixed is assigned later', () => {
    const source =
      'const OPTIONS = { unlessFixed: true }\nOPTIONS.unlessFixed = false\ndeleteEventFor(actor.userId, { id }, OPTIONS)'
    expect(unguarded(source)).toEqual([])
    expect(fixedKeys(source)).toEqual(['a fixed flag is assigned: OPTIONS.unlessFixed = false'])
  })

  it.each([
    ['the option written in place', `deleteEventFor(actor.userId, { id }, ${UNLESS})`],
    [
      'the option in one constant',
      'const UNLESS_FIXED: WriteOptions = { unlessFixed: true }\nupdateEventFor(actor.userId, { id }, UNLESS_FIXED)\nupdateSeriesOccurrencesFor(actor.userId, { eventId }, UNLESS_FIXED)',
    ],
    ['a quoted option key', "deleteEventFor(actor.userId, { id }, { 'unlessFixed': true })"],
    ['a core call that takes no options', 'createEventFor(actor.userId, { title })'],
    ['a local function of another name', 'deleteEvent(actor.userId, { id })'],
  ])('allows a guarded write with %s', (_name, source) => {
    expect(unguarded(source)).toEqual([])
  })
})

// The check-in rules (docs/agents/mcp-core.md): an MCP tool has no person at
// the screen, so its check-in save must pass `{ unattended: true }`, which
// holds the save to the check-in window and keeps a `didnt` off a fixed event
// the TTL sweep could then delete. Read from the syntax tree like the fixed
// rule above, and as strictly: the option must be readable as written.
describe('the check-in rules in src/server/mcp', () => {
  it('the scan is not vacuous: it knows the core save that takes check-in options', () => {
    expect([...unattendedCoreSaves()]).toEqual([['saveDayCheckInFor', 2]])
  })

  it('the one MCP call of the check-in save is in write-tools.ts', () => {
    const callers = mcpFiles.filter((file) =>
      coreCalls(file, read(file)).includes('saveDayCheckInFor'),
    )
    expect(callers).toEqual([MCP_WRITE_TOOLS])
  })

  it('every MCP check-in save is called with unattended: true', () => {
    expect(mcpFiles.flatMap((file) => attendedSaveViolations(file, read(file)))).toEqual([])
  })

  it.each([
    ['no options at all', 'saveDayCheckInFor(actor.userId, { entries: [entry] })'],
    ['empty options', 'saveDayCheckInFor(actor.userId, { entries }, {})'],
    ['unattended: false', 'saveDayCheckInFor(actor.userId, { entries }, { unattended: false })'],
    ['unattended set from a value', 'saveDayCheckInFor(actor.userId, { entries }, { unattended })'],
    [
      'options chosen at run time',
      'saveDayCheckInFor(actor.userId, { entries }, input.old ? {} : { unattended: true })',
    ],
    [
      'options with a spread that could switch the rules off',
      'saveDayCheckInFor(actor.userId, { entries }, { unattended: true, ...extra })',
    ],
    [
      'unattended written twice',
      'saveDayCheckInFor(actor.userId, { entries }, { unattended: true, unattended: false })',
    ],
    [
      'a constant that switches the rules off',
      'const RULES = { unattended: false }\nsaveDayCheckInFor(actor.userId, { entries }, RULES)',
    ],
    [
      'a variable that can be reassigned',
      'let rules = { unattended: true }\nsaveDayCheckInFor(actor.userId, { entries }, rules)',
    ],
    ['the fixed option in its place', `saveDayCheckInFor(actor.userId, { entries }, ${UNLESS})`],
    ['arguments that are spread in', 'saveDayCheckInFor(...args)'],
  ])('refuses a check-in save with %s', (_name, source) => {
    expect(attended(source)).not.toEqual([])
  })

  it('refuses a constant whose unattended is assigned later', () => {
    const source =
      'const RULES = { unattended: true }\nRULES.unattended = false\nsaveDayCheckInFor(actor.userId, { entries }, RULES)'
    expect(fixedKeys(source)).toEqual(['a fixed flag is assigned: RULES.unattended = false'])
  })

  it.each([
    [
      'the option written in place',
      'saveDayCheckInFor(actor.userId, { entries }, { unattended: true })',
    ],
    [
      'the option in one constant',
      'const UNATTENDED: CheckInOptions = { unattended: true }\nsaveDayCheckInFor(actor.userId, { entries }, UNATTENDED)',
    ],
    ['a core call that takes no check-in options', 'createEventFor(actor.userId, { title })'],
    ['a local function of another name', 'saveDayCheckIn(actor.userId, { entries })'],
  ])('allows a check-in save with %s', (_name, source) => {
    expect(attended(source)).toEqual([])
  })
})
