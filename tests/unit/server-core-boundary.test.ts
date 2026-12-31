import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  ROOT,
  SOURCE_FILE,
  SRC,
  TEST_FILE,
  WILDCARD,
  allFiles,
  descendants,
  dynamicSpecifier,
  hasModifier,
  isOpaque,
  moduleText,
  parse as parseSource,
  resolveSpecifier,
  sourceFiles,
  staticSpecifier,
  type FunctionNode,
} from './support/source-scan'

// cybond-specs#37: src/server/core holds the business logic that takes an
// explicit `userId` (docs/agents/mcp-core.md). Its callers derive that id from
// a verified identity first: `auth()` in a 'use server' wrapper today, an MCP
// access token later. So the core must never become a client-callable
// endpoint ('use server' in a core file, or a 'use server' export taking a
// userId) and must never be bundled into the browser (a 'use client' module
// reaching it through value imports). A 'use server' file is where the walk
// stops: Next replaces it with server references in a client bundle, which is
// how a client component calls the wrappers without reaching the core.

// The scans below re-read the same file many times: one syntax tree per (file, source).
const parseCache = new Map<string, ts.SourceFile>()
function parse(file: string, source: string): ts.SourceFile {
  const key = `${file}\0${source}`
  const cached = parseCache.get(key)
  if (cached !== undefined) return cached
  const tree = parseSource(file, source)
  parseCache.set(key, tree)
  return tree
}

const CORE_DIR = path.join(SRC, 'server', 'core')
/** The MCP server and its tools: they hand the core a userId, so the same wall applies. */
const MCP_DIR = path.join(SRC, 'server', 'mcp')
/** The pure helpers written for the MCP tools. The fixed, check-in and database rules read them too. */
const LIB_MCP_DIR = path.join(SRC, 'lib', 'mcp')
const DB_DIR = path.join(SRC, 'db')

const CORE_SPECIFIER = /^@\/server\/core(?:\/|$)/
/** The core's client-facing names: the userId-parameter functions. */
const CORE_FUNCTION = /For$/
const USER_ID = /\buserId\b/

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

const coreFiles = sourceFiles(CORE_DIR)
const isLibMcp = (file: string): boolean => file.startsWith(LIB_MCP_DIR + path.sep)
/** Where the MCP rules look: the tools, and the helpers written for them. */
const isScanned = (file: string): boolean => isMcp(file) || isLibMcp(file)
const mcpFiles = existsSync(MCP_DIR) ? sourceFiles(MCP_DIR) : []
const libMcpFiles = existsSync(LIB_MCP_DIR) ? sourceFiles(LIB_MCP_DIR) : []
const scannedFiles = [...mcpFiles, ...libMcpFiles]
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
    expect(libMcpFiles.map(relative)).toContain('src/lib/mcp/untrusted-content.ts')
  })

  it('no MCP file is a server-action or a client module', () => {
    const offending = scannedFiles.filter(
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

  it('isScanned adds the files under src/lib/mcp, and no others', () => {
    expect(scannedFiles.every(isScanned)).toBe(true)
    expect(isScanned(path.join(LIB_MCP_DIR, 'untrusted-content.ts'))).toBe(true)
    expect(isMcp(path.join(LIB_MCP_DIR, 'untrusted-content.ts'))).toBe(false)
    expect(isScanned(path.join(SRC, 'lib', 'habits.ts'))).toBe(false)
    expect(isScanned(`${LIB_MCP_DIR}-other${path.sep}text.ts`)).toBe(false)
    expect(isScanned(path.join(CORE_DIR, 'events.ts'))).toBe(false)
  })

  it('no MCP file reaches a session read or the Google services, however far down: identity is the actor', () => {
    expect(AUTH_FILES.some((file) => existsSync(file))).toBe(true)
    expect(existsSync(SERVICES_DIR)).toBe(true)
    const offending = scannedFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter((reached) => AUTH_FILES.includes(reached) || isService(reached))
        .map((reached) => `${relative(file)} -> ${relative(reached)}`),
    )
    expect(offending).toEqual([])
  })

  it('no MCP file reaches a server action, which would read a session', () => {
    const offending = scannedFiles.flatMap((file) =>
      [...walkFrom(file).serverReferences].map(
        (action) => `${relative(file)} -> ${relative(action)}`,
      ),
    )
    expect(offending).toEqual([])
  })

  it('no MCP file reaches the profile queries, the only cross-user reads', () => {
    const offending = scannedFiles.filter((file) => walkFrom(file).bundled.has(PROFILE_QUERIES))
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

// cybond-specs#37: src/server/oauth is the authorization server's store and
// token service. Like the core it takes the caller's userId as a parameter
// (`revokeConnection`), and it mints, hashes and compares every secret. So it
// is a plain server-only module: never a server-action module (each export
// would become a client-callable endpoint) and never bundled into the browser.
const OAUTH_DIR = path.join(SRC, 'server', 'oauth')
const isOAuth = (file: string): boolean => file.startsWith(OAUTH_DIR + path.sep)
const oauthFiles = existsSync(OAUTH_DIR) ? sourceFiles(OAUTH_DIR) : []

describe('src/server/oauth boundary', () => {
  it('the scan is not vacuous', () => {
    expect(oauthFiles.map(relative)).toEqual(
      expect.arrayContaining(['src/server/oauth/store.ts', 'src/server/oauth/tokens.ts']),
    )
  })

  it('isOAuth names the files under src/server/oauth and no others', () => {
    expect(oauthFiles.every(isOAuth)).toBe(true)
    expect(isOAuth(OAUTH_DIR)).toBe(false)
    expect(isOAuth(`${OAUTH_DIR}-other${path.sep}store.ts`)).toBe(false)
    expect(isOAuth(path.join(CORE_DIR, 'events.ts'))).toBe(false)
  })

  it('no OAuth file is a server-action or a client module', () => {
    const offending = oauthFiles.filter(
      (file) => hasDirective(read(file), 'use server') || hasDirective(read(file), 'use client'),
    )
    expect(offending.map(relative)).toEqual([])
  })

  it('no client module reaches src/server/oauth through value imports', () => {
    const offending = clientFiles.flatMap((file) =>
      [...walkFrom(file).bundled]
        .filter(isOAuth)
        .map((reached) => `${relative(file)} -> ${relative(reached)}`),
    )
    expect(offending).toEqual([])
  })

  // Settings → Connected apps types its rows from the store and calls the
  // Disconnect action: the walk must stop at the action and skip the type
  // import, so the store's userId-taking revokeConnection never ships.
  it('the Connected apps section reaches the store only through its server action', () => {
    const section = path.join(SRC, 'app', '(app)', 'settings', 'connected-apps-section.tsx')
    expect(clientFiles).toContain(section)
    const walk = walkFrom(section)
    expect([...walk.serverReferences].map(relative)).toContain(
      'src/server/actions/oauth-connections.ts',
    )
    expect([...walk.bundled].filter(isOAuth)).toEqual([])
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

// The signed ticket behind the MCP consent cookie and the calendar connect
// cookie. It derives its key from AUTH_SECRET, and it sits outside the
// directories the scans above cover, so it is held to the same rule by name.
const SIGNED_TICKET = path.join(SRC, 'server', 'signed-ticket.ts')

describe('src/server/signed-ticket.ts boundary', () => {
  it('the scan is not vacuous: the walk reaches it through both cookies', () => {
    expect(allFiles).toContain(SIGNED_TICKET)
    for (const cookie of ['oauth/consent-cookie', 'connections/connect-cookie']) {
      const walk = walkFixture(`import '@/server/${cookie}'`)
      expect([...walk.bundled]).toContain(SIGNED_TICKET)
    }
  })

  it('is not a server-action or a client module', () => {
    expect(hasDirective(read(SIGNED_TICKET), 'use server')).toBe(false)
    expect(hasDirective(read(SIGNED_TICKET), 'use client')).toBe(false)
  })

  it('no client module reaches it through value imports', () => {
    const offending = clientFiles.filter((file) => walkFrom(file).bundled.has(SIGNED_TICKET))
    expect(offending.map(relative)).toEqual([])
  })
})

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
const FIXED_KEYS: ReadonlySet<string> = new Set(['fixed', 'allowFixed', 'confirmedFixed'])
/** The option that puts the fixed check in a core write's own WHERE. */
const GUARD_KEY = 'unlessFixed'
const WRITE_OPTIONS_TYPE = 'WriteOptions'
/** The option that holds a check-in save to the rules for a caller with no person at the screen. */
const UNATTENDED_KEY = 'unattended'
/** The option that lets a `didnt` set a completed event back to pending. Pinned to one place, below. */
const REOPEN_KEY = 'reopenCompleted'
/** The option that lets a check-in be saved on a goal's done event. Pinned to the same place. */
const GOAL_KEY = 'goalDoneEvent'
/** The check-in options only a grant that holds `cybond.write` may be given. */
const WRITE_SCOPE_KEYS: readonly string[] = [REOPEN_KEY, GOAL_KEY]
/** The keys no MCP file may write to an object once it is built. */
const FLAG_KEYS: ReadonlySet<string> = new Set([
  ...FIXED_KEYS,
  GUARD_KEY,
  UNATTENDED_KEY,
  ...WRITE_SCOPE_KEYS,
])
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
    if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference)
    ) {
      const required = moduleText(statement.moduleReference.expression)
      if (required !== null && targetsCore(tree, required)) {
        violations.push(`the core is imported other than by name: ${statement.getText()}`)
      }
      continue
    }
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
 * file (src/server/mcp or src/lib/mcp) it is imported from. By name alone, without scopes, so it finds more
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
        .filter(isScanned)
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

function isAssignment(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
}

/**
 * The key a member access names: `*` when it is not literal text, null for a
 * number (a list slot) and for anything that is not a member access.
 */
function accessKey(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (!ts.isElementAccessExpression(node)) return null
  const key = node.argumentExpression
  if (ts.isNumericLiteral(key)) return null
  return ts.isStringLiteralLike(key) ? key.text : WILDCARD
}

/**
 * True for the parts a destructuring target is written through: `[a.b]`,
 * `{ k: a.b }`, `(a.b)`, and a cast around it (`a.b as T`, `<T>a.b`,
 * `a.b satisfies T`, `a.b!`), which is still the target (#281).
 */
function isPatternPart(node: ts.Node): boolean {
  return (
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isSpreadElement(node) ||
    ts.isSpreadAssignment(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node)
  )
}

/**
 * What writes to `node`, or null when it is only read: an assignment whose
 * target it is (directly, or inside a destructuring pattern), a `for...of` or
 * `for...in` that assigns to it, a `delete`, `++` or `--`.
 */
function writeOf(node: ts.Node): ts.Node | null {
  let current = node
  for (let parent = node.parent; parent !== undefined; current = parent, parent = parent.parent) {
    if (ts.isBinaryExpression(parent) && isAssignment(parent.operatorToken.kind)) {
      return parent.left === current ? parent : null
    }
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      return parent.initializer === current ? parent : null
    }
    if (ts.isDeleteExpression(parent)) return parent
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
      const steps =
        parent.operator === ts.SyntaxKind.PlusPlusToken ||
        parent.operator === ts.SyntaxKind.MinusMinusToken
      return steps ? parent : null
    }
    if (!isPatternPart(parent)) return null
  }
  return null
}

/**
 * Why a member access is refused, or null. A write to `x.fixed`,
 * `x['allowFixed']`, the guard option, `unattended` or `reopenCompleted` is,
 * and so is a write through a key that is not literal text (`x[name] = ...`),
 * which could be any of them.
 */
function flagWrite(node: ts.Node): string | null {
  const key = accessKey(node)
  if (key === null || !(FLAG_KEYS.has(key) || key === WILDCARD)) return null
  const write = writeOf(node)
  if (write === null) return null
  return key === WILDCARD
    ? `a key the scan cannot read is assigned: ${write.getText()}`
    : `a fixed flag is assigned: ${write.getText()}`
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
    const written = flagWrite(node)
    if (written !== null) found.push(written)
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

/**
 * Every place a source declares `name`: a variable, a name in a pattern, a
 * parameter, a function, a class, an enum, a namespace or an import.
 */
function bindingSites(tree: ts.SourceFile, name: string): ts.Node[] {
  return descendants(tree).flatMap((node): ts.Node[] => {
    if (!ts.isIdentifier(node) || node.text !== name) return []
    const parent = node.parent
    const declares =
      (ts.isVariableDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isClassExpression(parent) ||
        ts.isEnumDeclaration(parent) ||
        ts.isModuleDeclaration(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isImportEqualsDeclaration(parent)) &&
      parent.name === node
    return declares ? [parent] : []
  })
}

/**
 * What the one `const` of that name is set to. Null when the name is declared
 * twice anywhere in the file (a local, a parameter or an import that shadows
 * it), is not a `const`, or is taken out of a pattern.
 */
function constantOf(tree: ts.SourceFile, name: string): ts.Expression | null {
  const [only, ...others] = bindingSites(tree, name)
  if (only === undefined || others.length > 0 || !ts.isVariableDeclaration(only)) return null
  if ((only.parent.flags & ts.NodeFlags.Const) === 0) return null
  return only.initializer ?? null
}

/**
 * The object literal a constant is set to: the literal itself, or the one
 * literal inside `Object.freeze({...})`. Null for anything else, and for a
 * freeze when the file declares its own `Object` (a local, a parameter, an
 * import), which could be any function.
 */
function frozenLiteral(
  tree: ts.SourceFile,
  value: ts.Expression,
): ts.ObjectLiteralExpression | null {
  if (ts.isObjectLiteralExpression(value)) return value
  if (!ts.isCallExpression(value) || value.arguments.length !== 1) return null
  const callee = value.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken !== undefined) return null
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== 'Object') return null
  if (callee.name.text !== 'freeze' || bindingSites(tree, 'Object').length > 0) return null
  const [literal] = value.arguments
  return literal !== undefined && ts.isObjectLiteralExpression(literal) ? literal : null
}

/** The object literal an options argument is: written in place, or the one `const` it names. */
function optionsLiteral(
  tree: ts.SourceFile,
  argument: ts.Expression | undefined,
): ts.ObjectLiteralExpression | null {
  if (argument === undefined) return null
  if (ts.isObjectLiteralExpression(argument)) return argument
  if (!ts.isIdentifier(argument)) return null
  const initializer = constantOf(tree, argument.text)
  return initializer !== null ? frozenLiteral(tree, initializer) : null
}

/** True for a member that could set any key: a spread, or a key that is not literal text. */
function isUnreadableMember(member: ts.ObjectLiteralElementLike): boolean {
  return ts.isSpreadAssignment(member) || memberKey(member) === WILDCARD
}

/** True when the argument is, for certain, an object whose `key` is the literal `true`. */
function setsOption(
  tree: ts.SourceFile,
  argument: ts.Expression | undefined,
  key: string,
): boolean {
  const options = optionsLiteral(tree, argument)
  if (options === null || options.properties.some(isUnreadableMember)) return false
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
      ['updateSeriesFor', 3],
      ['updateSeriesOccurrencesFor', 2],
    ])
  })

  it('the scan sees every core function the MCP files call, and no new one slips in unread', () => {
    const called = new Set(scannedFiles.flatMap((file) => coreCalls(file, read(file))))
    // A new core write here needs its own look: the create-series functions
    // honour `fixed` and take no `unlessFixed`.
    expect([...called].sort()).toEqual([
      'createEventFor',
      'deleteEventFor',
      'deleteSeriesFor',
      'getDayRatingsFor',
      'getEventFor',
      'getHabitsFor',
      'getScheduleFor',
      'getWriteTargetFor',
      'listSeriesFor',
      'saveDayCheckInFor',
      'searchEventsFor',
      'setDayRatingFor',
      'toMcpEvent',
      'updateEventFor',
      'updateSeriesOccurrencesFor',
    ])
    expect(coreCalls(MCP_WRITE_TOOLS, read(MCP_WRITE_TOOLS))).toEqual(
      // No MCP tool edits a whole series: only Cy's cards do (below).
      expect.arrayContaining(
        [...guardedCoreWrites().keys()].filter((name) => name !== 'updateSeriesFor'),
      ),
    )
  })

  it('no MCP file hands a core call a fixed or allowFixed key', () => {
    expect(scannedFiles.flatMap((file) => fixedKeyViolations(file, read(file)))).toEqual([])
  })

  it('every core write that takes options is called with unlessFixed: true', () => {
    expect(scannedFiles.flatMap((file) => unguardedWriteViolations(file, read(file)))).toEqual([])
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
    [
      'a confirmedFixed key',
      'updateEventFor(actor.userId, { id: input.id }, { unlessFixed: true, confirmedFixed: true })',
    ],
    ['a quoted key', "createEventFor(actor.userId, { title: input.title, 'fixed': false })"],
    ['a computed key', "createEventFor(actor.userId, { ['allowFixed']: true })"],
    ['a key the scan cannot read', 'createEventFor(actor.userId, { [name]: true })'],
    ['a shorthand key', 'const fixed = false\ncreateEventFor(actor.userId, { title, fixed })'],
    [
      'a fixed key in a frozen constant',
      'const EXTRA = Object.freeze({ fixed: true })\ncreateEventFor(actor.userId, { title, ...EXTRA })',
    ],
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
    ['a guarded write run through .call', 'deleteEventFor.call(null, actor.userId, { id })'],
    ['a guarded write run through .apply', 'deleteEventFor.apply(null, [actor.userId, { id }])'],
    [
      'a guarded write bound for later',
      'const remove = deleteEventFor.bind(null, actor.userId)\nremove({ id })',
    ],
    [
      'a core function under a second name',
      'const remove = deleteEventFor\nremove(actor.userId, { id })',
    ],
    ['a core function called through parentheses', '(0, deleteEventFor)(actor.userId, { id })'],
    [
      'a namespace import that hands no key',
      "import * as events from '@/server/core/events'\nevents.deleteEventFor(actor.userId, { id })",
    ],
    [
      'a default import of the core',
      "import events from '@/server/core/events'\nevents.deleteEventFor(actor.userId, { id })",
    ],
    ['a key joined from two strings', "createEventFor(actor.userId, { ['fix' + 'ed']: true })"],
    ['a key in a template', 'createEventFor(actor.userId, { [`allowFixed`]: true })'],
    [
      'a key the scan cannot read beside the guard option',
      'updateEventFor(actor.userId, { id }, { unlessFixed: true, [name]: false })',
    ],
    [
      'a flag assigned through a key that is not literal text',
      'const event = { title }\nevent[name] = true\ncreateEventFor(actor.userId, event)',
    ],
    [
      'a flag assigned through a key joined from two strings',
      "const event = { title }\nevent['fix' + 'ed'] = true\ncreateEventFor(actor.userId, event)",
    ],
    // #281: a cast around the target is still the target of the write. Each
    // line ends in a semicolon, or the parenthesised target reads as a call.
    [
      'a flag assigned through a key that is not literal text, under an as cast',
      'const event = { title };\n(event[name] as boolean) = true\ncreateEventFor(actor.userId, event)',
    ],
    [
      'a flag assigned through a key that is not literal text, under an angle-bracket cast',
      'const event = { title };\n(<boolean>event[name]) = true\ncreateEventFor(actor.userId, event)',
    ],
    [
      'a flag assigned through a key that is not literal text, under satisfies',
      'const event = { title };\n(event[name] satisfies boolean) = true\ncreateEventFor(actor.userId, event)',
    ],
    [
      'a flag assigned by a quoted name under a cast',
      "const OPTIONS = { unlessFixed: true };\n(OPTIONS['unlessFixed'] as boolean) = false",
    ],
    ['a flag assigned by an array pattern under a cast', '[OPTIONS[key] as boolean] = [false]'],
    ['a flag deleted', 'const OPTIONS = { unlessFixed: true }\ndelete OPTIONS.unlessFixed'],
    ['a flag deleted by a quoted name', "delete RULES['unattended']"],
    ['a flag counted down', 'OPTIONS.unlessFixed--'],
    ['a flag assigned by an object pattern', '({ flag: event.fixed } = other)'],
    ['a flag assigned by an array pattern', '[OPTIONS.unlessFixed] = [false]'],
    ['a flag assigned by a pattern with a default', '({ on: RULES.unattended = false } = {})'],
    ['a flag assigned by a loop', 'for (RULES.unattended of [false]) {\n}'],
    [
      'reopenCompleted assigned',
      'const RULES = { unattended: true }\nRULES.reopenCompleted = true',
    ],
    ['reopenCompleted assigned by a quoted name', "RULES['reopenCompleted'] = true"],
  ])('refuses %s', (_name, source) => {
    expect(fixedKeys(source)).not.toEqual([])
  })

  it('follows a name into a src/lib/mcp helper', () => {
    const helper = path.join(LIB_MCP_DIR, 'untrusted-content.ts')
    const source =
      "import { EXTRA } from '@/lib/mcp/untrusted-content'\ncreateEventFor(actor.userId, { title, ...EXTRA })"
    expect(fixedKeys(source)).toEqual([])
    treeCache.set(helper, parse(helper, 'export const EXTRA = { fixed: false }'))
    try {
      expect(fixedKeys(source)).toEqual(['createEventFor is handed the key fixed: fixed: false'])
    } finally {
      treeCache.delete(helper)
    }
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
    ['a list slot written by its number', 'const list = [title]\nlist[0] = input.title'],
    ['the flag read into a pattern', 'const { fixed } = target.data\nreport(fixed)'],
    [
      'the flag read on the right of an assignment',
      'const seen = { on: false }\nseen.on = target.data.fixed\n;[seen.on] = [target.data.fixed]',
    ],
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
    [
      'a key the scan cannot read beside the option',
      'deleteEventFor(actor.userId, { id }, { unlessFixed: true, [name]: false })',
    ],
    [
      'a getter in place of the option',
      'deleteEventFor(actor.userId, { id }, { get unlessFixed() {\n  return false\n} })',
    ],
    ['true under a cast', 'deleteEventFor(actor.userId, { id }, { unlessFixed: true as boolean })'],
    [
      "a parameter of the constant's name",
      'const OPTIONS = { unlessFixed: true }\nfunction f(OPTIONS: WriteOptions) {\n  return deleteEventFor(actor.userId, { id }, OPTIONS)\n}',
    ],
    [
      "a function of the constant's name",
      'const OPTIONS = { unlessFixed: true }\nfunction f() {\n  function OPTIONS() {}\n  return deleteEventFor(actor.userId, { id }, OPTIONS)\n}',
    ],
    [
      'the rest of a pattern that took the option out',
      'const { unlessFixed: on, ...OPTIONS } = { unlessFixed: true }\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      "an import of the constant's name",
      "import { OPTIONS } from '@/lib/options'\nfunction f() {\n  const OPTIONS = { unlessFixed: true }\n}\ndeleteEventFor(actor.userId, { id }, OPTIONS)",
    ],
    [
      'a frozen constant beside a local Object',
      'const Object = { freeze: () => ({}) }\nconst OPTIONS = Object.freeze({ unlessFixed: true })\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      'a frozen constant under a parameter named Object',
      'function f(Object: ObjectConstructor) {\n  const OPTIONS = Object.freeze({ unlessFixed: true })\n  return deleteEventFor(actor.userId, { id }, OPTIONS)\n}',
    ],
    [
      'a frozen constant with a second argument',
      'const OPTIONS = Object.freeze({ unlessFixed: true }, extra)\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      'a constant sealed, not frozen',
      'const OPTIONS = Object.seal({ unlessFixed: true })\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      'a frozen name, not a literal',
      'const OFF = { unlessFixed: false }\nconst OPTIONS = Object.freeze(OFF)\ndeleteEventFor(actor.userId, { id }, OPTIONS)',
    ],
    [
      'a freeze reached through a computed name',
      "const OPTIONS = Object['freeze']({ unlessFixed: true })\ndeleteEventFor(actor.userId, { id }, OPTIONS)",
    ],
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
    [
      'the option in one frozen constant',
      'const UNLESS_FIXED: Readonly<WriteOptions> = Object.freeze({ unlessFixed: true })\ndeleteEventFor(actor.userId, { id }, UNLESS_FIXED)',
    ],
    ['a quoted option key', "deleteEventFor(actor.userId, { id }, { 'unlessFixed': true })"],
    ['a core call that takes no options', 'createEventFor(actor.userId, { title })'],
    ['a local function of another name', 'deleteEvent(actor.userId, { id })'],
  ])('allows a guarded write with %s', (_name, source) => {
    expect(unguarded(source)).toEqual([])
  })
})

// Cy's event writes (#257, docs/agents/chat.md): the chat tools reach the core
// through one plain module, held to the MCP fixed rule. Cy never fixes,
// unfixes or moves a fixed event, so its writes carry `{ unlessFixed: true }`.
describe('the fixed rule in the chat event writes', () => {
  const CHAT_EVENT_WRITES = path.join(SRC, 'server', 'chat-event-writes.ts')

  it('calls only the two single-event writes, both guarded', () => {
    expect(coreCalls(CHAT_EVENT_WRITES, read(CHAT_EVENT_WRITES)).sort()).toEqual([
      'deleteEventFor',
      'updateEventFor',
    ])
    expect(unguardedWriteViolations(CHAT_EVENT_WRITES, read(CHAT_EVENT_WRITES))).toEqual([])
  })

  it('hands the core no fixed or allowFixed key', () => {
    expect(fixedKeyViolations(CHAT_EVENT_WRITES, read(CHAT_EVENT_WRITES))).toEqual([])
  })

  it('is plain: no directive, no session read', () => {
    const source = read(CHAT_EVENT_WRITES)
    expect(hasDirective(source, 'use server')).toBe(false)
    expect(hasDirective(source, 'use client')).toBe(false)
    expect(importsOf(CHAT_EVENT_WRITES).filter((s) => SESSION_OR_GOOGLE.test(s))).toEqual([])
  })
})

// Cy's series cards write a whole series through one more plain module, held to
// the same rule: a fixed series takes no change from Cy at all.
describe('the fixed rule in the chat series changes', () => {
  const CHAT_SERIES_CHANGES = path.join(SRC, 'server', 'chat-series-changes.ts')

  it('calls only the count of kept sessions and the series update, guarded', () => {
    expect(coreCalls(CHAT_SERIES_CHANGES, read(CHAT_SERIES_CHANGES))).toEqual([
      'countKeptOnEditFor',
      'updateSeriesFor',
    ])
    expect(unguardedWriteViolations(CHAT_SERIES_CHANGES, read(CHAT_SERIES_CHANGES))).toEqual([])
  })

  it('is plain: no directive, no session read, and in no client bundle', () => {
    const source = read(CHAT_SERIES_CHANGES)
    expect(hasDirective(source, 'use server')).toBe(false)
    expect(hasDirective(source, 'use client')).toBe(false)
    expect(importsOf(CHAT_SERIES_CHANGES).filter((s) => SESSION_OR_GOOGLE.test(s))).toEqual([])
    const offending = clientFiles.filter((file) => walkFrom(file).bundled.has(CHAT_SERIES_CHANGES))
    expect(offending.map(relative)).toEqual([])
  })
})

// Session progression takes the caller's userId, like the core: saveCheckInChanges
// hands it the id auth() gave, and the phone app's save the token row's, so it
// must never be an endpoint or be bundled.
describe('the session progression module', () => {
  const PROGRESSION = path.join(SRC, 'server', 'session-progression.ts')

  it('is plain: no directive, no session read', () => {
    const source = read(PROGRESSION)
    expect(hasDirective(source, 'use server')).toBe(false)
    expect(hasDirective(source, 'use client')).toBe(false)
    expect(importsOf(PROGRESSION).filter((s) => SESSION_OR_GOOGLE.test(s))).toEqual([])
  })

  it('no client module reaches it through value imports', () => {
    expect(existsSync(PROGRESSION)).toBe(true)
    const offending = clientFiles.filter((file) => walkFrom(file).bundled.has(PROGRESSION))
    expect(offending.map(relative)).toEqual([])
  })
})

// The check-in's lock and series read take the caller's userId, like the core:
// both saves hand them an id already verified, so the module must never be an
// endpoint or be bundled.
describe('the check-in writes module', () => {
  const CHECK_IN_WRITES = path.join(SRC, 'server', 'check-in-writes.ts')

  it('is plain: no directive, no session read', () => {
    const source = read(CHECK_IN_WRITES)
    expect(hasDirective(source, 'use server')).toBe(false)
    expect(hasDirective(source, 'use client')).toBe(false)
    expect(importsOf(CHECK_IN_WRITES).filter((s) => SESSION_OR_GOOGLE.test(s))).toEqual([])
  })

  it('no client module reaches it through value imports', () => {
    expect(existsSync(CHECK_IN_WRITES)).toBe(true)
    const offending = clientFiles.filter((file) => walkFrom(file).bundled.has(CHECK_IN_WRITES))
    expect(offending.map(relative)).toEqual([])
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
    const callers = scannedFiles.filter((file) =>
      coreCalls(file, read(file)).includes('saveDayCheckInFor'),
    )
    expect(callers).toEqual([MCP_WRITE_TOOLS])
  })

  it('every MCP check-in save is called with unattended: true', () => {
    expect(scannedFiles.flatMap((file) => attendedSaveViolations(file, read(file)))).toEqual([])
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
    [
      'a renamed import and no options',
      "import { saveDayCheckInFor as save } from '@/server/core/check-ins'\nsave(actor.userId, { entries })",
    ],
    [
      'a local UNATTENDED that shadows the constant',
      'const UNATTENDED = { unattended: true }\nfunction f() {\n  const UNATTENDED = {}\n  return saveDayCheckInFor(actor.userId, { entries }, UNATTENDED)\n}',
    ],
    [
      'a parameter named UNATTENDED',
      'const UNATTENDED = { unattended: true }\nfunction f(UNATTENDED: CheckInOptions) {\n  return saveDayCheckInFor(actor.userId, { entries }, UNATTENDED)\n}',
    ],
    [
      'a key the scan cannot read beside the option',
      'saveDayCheckInFor(actor.userId, { entries }, { unattended: true, [name]: false })',
    ],
    [
      'a frozen constant beside a local Object',
      'const Object = { freeze: () => ({}) }\nconst UNATTENDED = Object.freeze({ unattended: true })\nsaveDayCheckInFor(actor.userId, { entries }, UNATTENDED)',
    ],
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
    [
      'the option in one frozen constant',
      'const UNATTENDED: Readonly<CheckInOptions> = Object.freeze({ unattended: true })\nsaveDayCheckInFor(actor.userId, { entries }, UNATTENDED)',
    ],
    ['a core call that takes no check-in options', 'createEventFor(actor.userId, { title })'],
    ['a local function of another name', 'saveDayCheckInChanges(actor.userId, { entries })'],
  ])('allows a check-in save with %s', (_name, source) => {
    expect(attended(source)).toEqual([])
  })
})

// The database stays behind the core. A tool that queried it directly would
// write its own `user_id` condition, or forget one; the core binds it once.
const DB_SPECIFIER = /^(?:@\/db|drizzle-orm)(?:\/|$)/
const isDb = (file: string): boolean => file.startsWith(DB_DIR + path.sep)

/** The module a node loads, type-only forms included: an import, a re-export, `import()`, `require()`, `typeof import()`. */
function loadedSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node)) return moduleText(node.moduleSpecifier)
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
    return moduleText(node.moduleSpecifier)
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return moduleText(node.moduleReference.expression)
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return moduleText(node.argument.literal as ts.Expression)
  }
  return dynamicSpecifier(node) ?? memberRequireSpecifier(node)
}

/**
 * The specifier of a `require` reached as a key (`module.require(...)`,
 * `process.mainModule?.require(...)`), else null. It loads a module as a bare
 * `require` does. A part that is not literal text reads as `*`.
 */
function memberRequireSpecifier(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null
  const callee = node.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'require') return null
  const [argument] = node.arguments
  if (argument === undefined) return WILDCARD
  return ts.isStringLiteralLike(argument) ? argument.text : WILDCARD
}

/**
 * The places an MCP source loads the database (`@/db`, any file under src/db)
 * or drizzle itself; empty when it does not. A type import counts: nothing
 * here has a reason to name a table. So does a dynamic import the scan
 * cannot read.
 */
function dbImportViolations(file: string, source: string): string[] {
  return descendants(parse(file, source)).flatMap((node) => {
    const specifier = loadedSpecifier(node)
    if (specifier === null) return []
    const loads =
      isOpaque(specifier) ||
      DB_SPECIFIER.test(specifier) ||
      resolveSpecifier(file, specifier).some(isDb)
    return loads ? [`${relative(file)} loads the database directly: ${node.getText()}`] : []
  })
}

describe('the database rule in src/server/mcp and src/lib/mcp', () => {
  it('no MCP file imports the database or drizzle directly', () => {
    expect(existsSync(DB_DIR)).toBe(true)
    expect(scannedFiles.flatMap((file) => dbImportViolations(file, read(file)))).toEqual([])
  })

  it.each([
    ['the database client', "import { db } from '@/db'"],
    ['the schema', "import { events } from '@/db/schema'"],
    ['the schema by a relative path', "import { events } from '../../db/schema'"],
    ['a type from the schema', "import type { Event } from '@/db/schema'"],
    ['drizzle', "import { eq } from 'drizzle-orm'"],
    ['a drizzle subpath', "import { drizzle } from 'drizzle-orm/neon-http'"],
    ['a drizzle type', "import type { SQL } from 'drizzle-orm'"],
    ['a namespace import', "import * as orm from 'drizzle-orm'"],
    ['a side-effect import', "import '@/db'"],
    ['a re-export', "export { db } from '@/db'"],
    ['an export star', "export * from '@/db/schema'"],
    ['a dynamic import', "const { db } = await import('@/db')"],
    ['a require', "const { eq } = require('drizzle-orm')"],
    ['a module.require', "const { eq } = module.require('drizzle-orm')"],
    ['a template that can name the database', 'const loaded = await import(`@/db/${name}`)'],
    ['a dynamic import the scan cannot read', 'const loaded = await import(name)'],
  ])('refuses %s', (_name, source) => {
    expect(dbImportViolations(MCP_FIXTURE, source)).not.toEqual([])
    expect(dbImportViolations(path.join(LIB_MCP_DIR, 'fixture.ts'), source)).not.toEqual([])
  })

  it.each([
    ['the core, which holds the queries', "import { getEventFor } from '@/server/core/reads'"],
    [
      'a module whose name only starts alike',
      "import { x } from '@/dbx'\nimport y from 'drizzle-orm-like'",
    ],
    [
      'the words in a comment or a string',
      "// import { db } from '@/db'\nconst text = \"from 'drizzle-orm'\"",
    ],
  ])('allows %s', (_name, source) => {
    expect(dbImportViolations(MCP_FIXTURE, source)).toEqual([])
  })
})

// The completed rule (docs/agents/mcp-core.md): `reopenCompleted` lets a
// `didnt` take a completed event back to pending, so only a grant that may
// change events may be given it. The option is therefore pinned to one place:
// write-tools.ts, as `reopenCompleted: true` in one constant, used once, on
// the branch that checked the actor's scopes for `cybond.write`.
const REOPEN_ALLOWED = [
  "const WRITE_SCOPE: McpScope = 'cybond.write'",
  'const UNATTENDED: CheckInOptions = { unattended: true }',
  'const MAY_REOPEN: CheckInOptions = { unattended: true, reopenCompleted: true }',
  'const call = async (actor: McpActor, input: Input) =>',
  '  write(',
  '    actor.scopes.includes(WRITE_SCOPE)',
  '      ? await saveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
  '      : await saveDayCheckInFor(actor.userId, { entries }, UNATTENDED),',
  '  )',
].join('\n')

const WRITE_SCOPE_NAME = 'cybond.write'
const ACTOR = 'actor'

/** True for exactly `actor.scopes.includes(x)`, `x` being `'cybond.write'` or the one constant that holds it. */
function isWriteScopeCheck(tree: ts.SourceFile, condition: ts.Expression): boolean {
  if (!ts.isCallExpression(condition) || condition.arguments.length !== 1) return false
  const callee = condition.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'includes') return false
  const scopes = callee.expression
  if (!ts.isPropertyAccessExpression(scopes) || scopes.name.text !== 'scopes') return false
  if (!ts.isIdentifier(scopes.expression) || scopes.expression.text !== ACTOR) return false
  const [scope] = condition.arguments
  if (scope === undefined) return false
  const value = ts.isIdentifier(scope) ? constantOf(tree, scope.text) : scope
  return value !== null && ts.isStringLiteralLike(value) && value.text === WRITE_SCOPE_NAME
}

/**
 * True when `node` runs only on the true side of a write-scope check, inside
 * a function whose first parameter is `actor`, in a file where `actor` is
 * never anything but a parameter.
 */
function onWriteScopeBranch(tree: ts.SourceFile, node: ts.Node): boolean {
  let checked = false
  let current = node
  for (let parent = node.parent; parent !== undefined; current = parent, parent = parent.parent) {
    if (ts.isConditionalExpression(parent) && parent.whenTrue === current) {
      checked ||= isWriteScopeCheck(tree, parent.condition)
    }
    if (ts.isIfStatement(parent) && parent.thenStatement === current) {
      checked ||= isWriteScopeCheck(tree, parent.expression)
    }
    if (!ts.isFunctionLike(parent)) continue
    const [first] = parent.parameters
    return (
      checked &&
      first !== undefined &&
      ts.isIdentifier(first.name) &&
      first.name.text === ACTOR &&
      bindingSites(tree, ACTOR).every(ts.isParameter)
    )
  }
  return false
}

/**
 * The constant a mention of `reopenCompleted` belongs to when it is written
 * the one allowed way: the plain key of `reopenCompleted: true` in the object
 * literal a `const` that is not exported is set to (bare, or frozen as
 * `frozenLiteral` reads it), with no spread and no unreadable key beside it.
 * Null for any other mention.
 */
function reopenConstant(tree: ts.SourceFile, mention: ts.Node): string | null {
  const member = mention.parent
  if (!ts.isIdentifier(mention) || !ts.isPropertyAssignment(member)) return null
  if (member.name !== mention || member.initializer.kind !== ts.SyntaxKind.TrueKeyword) return null
  const literal = member.parent
  const value = ts.isCallExpression(literal.parent) ? literal.parent : literal
  const declaration = value.parent
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return null
  if (hasModifier(declaration.parent.parent, ts.SyntaxKind.ExportKeyword)) return null
  if (literal.properties.some(isUnreadableMember)) return null
  const initializer = constantOf(tree, declaration.name.text)
  if (initializer === null) return null
  return frozenLiteral(tree, initializer) === literal ? declaration.name.text : null
}

/**
 * Why an MCP source could let a grant without `cybond.write` reopen a
 * completed event; empty when it cannot. Every mention of `reopenCompleted`
 * (a name or a quoted key, in code or in a type) is refused except the one
 * constant in write-tools.ts, and that constant must be used exactly once: as
 * the options of the check-in save, on the branch that checked the scope.
 */
function reopenViolations(file: string, source: string): string[] {
  return WRITE_SCOPE_KEYS.flatMap((key) => writeScopeOptionViolations(file, source, key))
}
/** `reopenViolations` for one of the two options: `key` is pinned as `reopenCompleted` is. */
function writeScopeOptionViolations(file: string, source: string, key: string): string[] {
  const tree = parse(file, source)
  const where = relative(file)
  const nodes = descendants(tree)
  const { names } = coreNames(tree)
  const saves = unattendedCoreSaves()
  const found: string[] = []
  const constants: string[] = []
  for (const mention of nodes) {
    if (!(ts.isIdentifier(mention) || ts.isStringLiteralLike(mention))) continue
    if (mention.text !== key) continue
    const constant = file === MCP_WRITE_TOOLS ? reopenConstant(tree, mention) : null
    if (constant === null) {
      found.push(`${where} names ${key} outside the one constant: ${mention.parent.getText()}`)
    } else constants.push(constant)
  }
  if (constants.length > 1) found.push(`${where} sets ${key} in ${constants.length} places`)
  for (const constant of constants) {
    const uses = nodes.filter(
      (node): node is ts.Identifier =>
        ts.isIdentifier(node) &&
        node.text === constant &&
        !isMemberName(node) &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node),
    )
    const scoped = uses.filter((use) => {
      const call = use.parent
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false
      const index = saves.get(names.get(call.expression.text) ?? '')
      return call.arguments[index ?? -1] === use && onWriteScopeBranch(tree, call)
    })
    if (uses.length !== 1 || scoped.length !== 1) {
      found.push(
        `${where} uses ${constant} other than once, as the check-in save's options on the ${WRITE_SCOPE_NAME} branch`,
      )
    }
  }
  return found
}
function reopens(source: string, file = MCP_WRITE_TOOLS): string[] {
  return reopenViolations(file, `${CORE_WRITE_IMPORTS}\n${source}`)
}
/** `REOPEN_ALLOWED` with one piece of it rewritten. */
function reopenWith(from: string, to: string): string {
  expect(REOPEN_ALLOWED).toContain(from)
  return REOPEN_ALLOWED.replace(from, to)
}

describe('the reopenCompleted pin in src/server/mcp and src/lib/mcp', () => {
  it('the scan is not vacuous: write-tools.ts names the option once', () => {
    const named = descendants(parse(MCP_WRITE_TOOLS, read(MCP_WRITE_TOOLS))).filter(
      (node) => ts.isIdentifier(node) && node.text === 'reopenCompleted',
    )
    expect(named).toHaveLength(1)
  })

  it('no MCP file names reopenCompleted outside the one constant on the write-scope branch', () => {
    expect(scannedFiles.flatMap((file) => reopenViolations(file, read(file)))).toEqual([])
  })

  it('allows the one constant, used on the branch that checked cybond.write', () => {
    expect(reopens(REOPEN_ALLOWED)).toEqual([])
    expect(reopens(reopenWith('includes(WRITE_SCOPE)', "includes('cybond.write')"))).toEqual([])
    expect(
      reopens(
        [
          "const WRITE_SCOPE = 'cybond.write'",
          'const MAY_REOPEN = { unattended: true, reopenCompleted: true }',
          'async function call(actor: McpActor) {',
          '  if (actor.scopes.includes(WRITE_SCOPE)) {',
          '    return saveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
          '  }',
          '  return saveDayCheckInFor(actor.userId, { entries }, { unattended: true })',
          '}',
        ].join('\n'),
      ),
    ).toEqual([])
  })

  it('allows the one constant frozen', () => {
    const frozen = reopenWith(
      '{ unattended: true, reopenCompleted: true }',
      'Object.freeze({ unattended: true, reopenCompleted: true })',
    )
    expect(reopens(frozen)).toEqual([])
  })

  it('allows a file that never names the option', () => {
    expect(reopens('saveDayCheckInFor(actor.userId, { entries }, { unattended: true })')).toEqual(
      [],
    )
    expect(reopens('const text = "the reopenCompleted option" // reopenCompleted')).toEqual([])
  })

  it.each([
    ['another MCP file', MCP_FIXTURE],
    ['a src/lib/mcp file', path.join(LIB_MCP_DIR, 'fixture.ts')],
  ])('refuses the allowed form in %s', (_name, file) => {
    expect(reopens(REOPEN_ALLOWED, file)).not.toEqual([])
  })

  it.each([
    ['the option switched off', reopenWith('reopenCompleted: true', 'reopenCompleted: false')],
    ['the option set from a value', reopenWith('reopenCompleted: true', 'reopenCompleted: on')],
    ['a shorthand option', reopenWith('reopenCompleted: true', 'reopenCompleted')],
    ['a quoted key', reopenWith('reopenCompleted: true', "'reopenCompleted': true")],
    ['a computed key', reopenWith('reopenCompleted: true', "['reopenCompleted']: true")],
    [
      'a spread in the constant',
      reopenWith('reopenCompleted: true }', 'reopenCompleted: true, ...more }'),
    ],
    ['a constant that can be reassigned', reopenWith('const MAY_REOPEN', 'let MAY_REOPEN')],
    [
      'the constant on the other branch',
      reopenWith('includes(WRITE_SCOPE)', 'includes(WRITE_SCOPE) === false'),
    ],
    [
      'a check that is not the scope check alone',
      reopenWith('includes(WRITE_SCOPE)', 'includes(WRITE_SCOPE) || input.force'),
    ],
    [
      'the check turned round',
      reopenWith('actor.scopes.includes(WRITE_SCOPE)', '!actor.scopes.includes(WRITE_SCOPE)'),
    ],
    [
      'a check for another scope',
      reopenWith('includes(WRITE_SCOPE)', "includes('cybond.checkins')"),
    ],
    [
      'a scope constant that names another scope',
      reopenWith("= 'cybond.write'", "= 'cybond.checkins'"),
    ],
    [
      'a scope constant declared twice',
      `${REOPEN_ALLOWED}\nfunction f(WRITE_SCOPE: string) {\n  return WRITE_SCOPE\n}`,
    ],
    [
      "scopes that are not the actor's",
      reopenWith('actor.scopes.includes', 'input.scopes.includes'),
    ],
    [
      "an actor that is not the handler's parameter",
      reopenWith('async (actor: McpActor, input: Input)', 'async (input: Input)'),
    ],
    ['a local actor', `const actor = { scopes: ['cybond.write'] }\n${REOPEN_ALLOWED}`],
    [
      'the constant on the else branch',
      reopenWith(
        'MAY_REOPEN)\n      : await saveDayCheckInFor(actor.userId, { entries }, UNATTENDED)',
        'UNATTENDED)\n      : await saveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
      ),
    ],
    [
      'the constant used with no check',
      'const MAY_REOPEN = { unattended: true, reopenCompleted: true }\nsaveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
    ],
    [
      'the option written in place',
      reopenWith(
        '{ entries }, MAY_REOPEN)',
        '{ entries }, { unattended: true, reopenCompleted: true })',
      ),
    ],
    [
      'the constant used twice',
      `${REOPEN_ALLOWED}\nsaveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)`,
    ],
    ['the constant under a second name', `${REOPEN_ALLOWED}\nconst AGAIN = MAY_REOPEN`],
    ['the constant exported', reopenWith('const MAY_REOPEN', 'export const MAY_REOPEN')],
    [
      'the constant handed to something that is not the check-in save',
      reopenWith(
        'await saveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
        'await save(actor.userId, { entries }, MAY_REOPEN)',
      ),
    ],
    ['the constant in the wrong argument', reopenWith('{ entries }, MAY_REOPEN)', 'MAY_REOPEN)')],
    [
      'a second constant with the option',
      `${REOPEN_ALLOWED}\nconst OTHER = { unattended: true, reopenCompleted: true }`,
    ],
    [
      'a local object of the same shape',
      `${REOPEN_ALLOWED}\nfunction f() {\n  const MAY_REOPEN = { unattended: true, reopenCompleted: true }\n}`,
    ],
    ['an assignment to the option', `${REOPEN_ALLOWED}\nUNATTENDED.reopenCompleted = true`],
    ['an assignment by a quoted name', `${REOPEN_ALLOWED}\nUNATTENDED['reopenCompleted'] = true`],
    ['a read of the option', `${REOPEN_ALLOWED}\nreport(MAY_REOPEN.reopenCompleted)`],
    ['the option in a type', `${REOPEN_ALLOWED}\ntype Rule = CheckInOptions['reopenCompleted']`],
    ['the option in a pattern', `${REOPEN_ALLOWED}\nconst { reopenCompleted } = rules`],
    [
      'the constant frozen beside a local Object',
      `const Object = { freeze: (rules: object) => rules }\n${reopenWith(
        '{ unattended: true, reopenCompleted: true }',
        'Object.freeze({ unattended: true, reopenCompleted: true })',
      )}`,
    ],
    [
      'the option in a frozen literal that is no constant',
      `${REOPEN_ALLOWED}\nsave(Object.freeze({ unattended: true, reopenCompleted: true }))`,
    ],
  ])('refuses %s', (_name, source) => {
    expect(reopens(source)).not.toEqual([])
  })

  it('says what it refuses', () => {
    expect(reopens('UNATTENDED.reopenCompleted = true')).toEqual([
      'src/server/mcp/write-tools.ts names reopenCompleted outside the one constant: UNATTENDED.reopenCompleted',
    ])
  })
})

// The done-event rule (docs/agents/mcp-core.md): `goalDoneEvent` lets a
// check-in land on the event a goal names as its done event, which changes
// that goal, so it is pinned exactly as `reopenCompleted` is, by the same scan.
describe('the goalDoneEvent pin in src/server/mcp and src/lib/mcp', () => {
  const GOAL_ALLOWED = REOPEN_ALLOWED.replace(
    'reopenCompleted: true }',
    'reopenCompleted: true, goalDoneEvent: true }',
  )
  function goalWith(from: string, to: string): string {
    expect(GOAL_ALLOWED).toContain(from)
    return GOAL_ALLOWED.replace(from, to)
  }

  it('the scan is not vacuous: write-tools.ts names the option once', () => {
    const named = descendants(parse(MCP_WRITE_TOOLS, read(MCP_WRITE_TOOLS))).filter(
      (node) => ts.isIdentifier(node) && node.text === 'goalDoneEvent',
    )
    expect(named).toHaveLength(1)
  })

  it('allows it beside reopenCompleted in the one constant on the cybond.write branch', () => {
    expect(GOAL_ALLOWED).not.toBe(REOPEN_ALLOWED)
    expect(reopens(GOAL_ALLOWED)).toEqual([])
  })

  it('reads text in comments and strings as text', () => {
    expect(reopens('const text = "the goalDoneEvent option" // goalDoneEvent')).toEqual([])
  })

  it('refuses it in any file but write-tools.ts', () => {
    const file = path.join(path.dirname(MCP_WRITE_TOOLS), 'read-tools.ts')
    expect(reopens(GOAL_ALLOWED, file)).not.toEqual([])
  })

  it.each([
    ['the option switched off', goalWith('goalDoneEvent: true', 'goalDoneEvent: false')],
    ['the option set from a value', goalWith('goalDoneEvent: true', 'goalDoneEvent: on')],
    ['a quoted key', goalWith('goalDoneEvent: true', "'goalDoneEvent': true")],
    ['a computed key', goalWith('goalDoneEvent: true', "['goalDoneEvent']: true")],
    [
      'the option on the constant every grant gets',
      goalWith('{ unattended: true }', '{ unattended: true, goalDoneEvent: true }'),
    ],
    [
      'the constant on the else branch',
      goalWith(
        'MAY_REOPEN)\n      : await saveDayCheckInFor(actor.userId, { entries }, UNATTENDED)',
        'UNATTENDED)\n      : await saveDayCheckInFor(actor.userId, { entries }, MAY_REOPEN)',
      ),
    ],
    ['another scope', goalWith("'cybond.write'", "'cybond.checkins'")],
    ['a negated check', goalWith('actor.scopes.includes', '!actor.scopes.includes')],
    [
      'a second constant',
      `${GOAL_ALLOWED}\nconst OTHER = { unattended: true, goalDoneEvent: true }`,
    ],
    ['an assignment to the option', `${GOAL_ALLOWED}\nUNATTENDED.goalDoneEvent = true`],
    ['an assignment by a quoted name', `${GOAL_ALLOWED}\nUNATTENDED['goalDoneEvent'] = true`],
    ['the option in a type', `${GOAL_ALLOWED}\ntype Rule = CheckInOptions['goalDoneEvent']`],
    ['the option in a pattern', `${GOAL_ALLOWED}\nconst { goalDoneEvent } = rules`],
  ])('refuses %s', (_name, source) => {
    expect(reopens(source)).not.toEqual([])
  })

  it('says what it refuses', () => {
    expect(reopens('UNATTENDED.goalDoneEvent = true')).toEqual([
      'src/server/mcp/write-tools.ts names goalDoneEvent outside the one constant: UNATTENDED.goalDoneEvent',
    ])
  })
})

// Identity (docs/agents/mcp-core.md, "The identity rule"): every core call in
// an MCP file acts for the actor the server was built for, so its first
// argument is `identityOf(actor)`, written exactly so. A core value that takes no
// identity is pinned by name. What `actor` is bound to is pinned too: the one
// value made in `createMcpServer` (`checkedActor(given)`), handed only as the
// bare name `actor` down a pinned chain (the relays below, a tool's `run`) to
// the first parameter of a tool's entry, the `call:` written in place in a
// `defineTool({...})` argument. Nothing else in either directory binds an
// actor, makes one (a cast, a typed literal) or calls a link of the chain.
const NOT_IDENTITY_CALLS: ReadonlySet<string> = new Set(['toMcpEvent'])
const ACTOR_TYPE = 'McpActor'
/** actor.ts's runtime guard: the id of an actor `checkedActor` made, or a throw. */
const IDENTITY_OF = 'identityOf'
/** What reads every key of an object at once, or one by a name the scan cannot follow. */
const REFLECTIVE_READS: ReadonlySet<string> = new Set([
  'values',
  'entries',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
])
const REFLECT = 'Reflect'
const OBJECT = 'Object'
const ACTOR_FILE = 'src/server/mcp/actor.ts'
/** The core calls the MCP files make today that take an identity: a new one is counted here. */
const CORE_IDENTITY_CALL_SITES = 15
/**
 * The top-level functions, by file, whose first parameter may be `actor`
 * besides a tool's entry. Each is only ever called by name with the bare
 * `actor` it was handed first, so each passes on the server's actor.
 */
const ACTOR_RELAYS: Readonly<Record<string, readonly string[]>> = {
  'src/server/mcp/actor.ts': ['identityOf'],
  'src/server/mcp/server.ts': ['callTool', 'answer', 'write', 'run'],
  'src/server/mcp/tool.ts': ['actorTimeZone'],
  'src/server/mcp/write-tools.ts': ['writeTarget', 'writtenEvent'],
}
/** Where the actor is made: `const actor = checkedActor(given)` in `createMcpServer`. */
const ACTOR_ORIGIN_FILE = 'src/server/mcp/server.ts'
const ACTOR_ORIGIN = 'createMcpServer'
const ACTOR_CHECK = 'checkedActor'
const ACTOR_MODULE = '@/server/mcp/actor'
/** Where a tool is made: `defineTool`, whose returned `run` hands its actor to the entry. */
const TOOL_FILE = 'src/server/mcp/tool.ts'
const TOOL_MODULE = '@/server/mcp/tool'
const DEFINE_TOOL = 'defineTool'
const ENTRY_KEY = 'call'
const RUN_KEY = 'run'
/** The keys a tool is entered by: each must be called with `actor` first, wherever it is read. */
const DISPATCH_KEYS: ReadonlySet<string> = new Set([ENTRY_KEY, RUN_KEY])
/** Generic types that hold their argument whole: `Readonly<McpActor>` is an actor too. */
const WHOLE_WRAPPERS: ReadonlySet<string> = new Set([
  'Readonly',
  'Required',
  'Partial',
  'NonNullable',
])

/** True for exactly `identityOf(actor)`, `identityOf` being actor.ts's, imported unrenamed and bound once. */
function isActorIdentity(tree: ts.SourceFile, argument: ts.Expression | undefined): boolean {
  return (
    argument !== undefined &&
    ts.isCallExpression(argument) &&
    argument.questionDotToken === undefined &&
    isBareName(argument.expression, IDENTITY_OF) &&
    argument.arguments.length === 1 &&
    isBareActor(argument.arguments[0]) &&
    importedOnce(tree, IDENTITY_OF, ACTOR_MODULE)
  )
}

/** True for exactly the name `actor`. */
function isBareActor(argument: ts.Expression | undefined): boolean {
  return argument !== undefined && ts.isIdentifier(argument) && argument.text === ACTOR
}

/** True for a type that is `McpActor` or holds it whole: `Readonly<McpActor>`, a union, an intersection. */
function namesActor(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false
  if (ts.isParenthesizedTypeNode(type)) return namesActor(type.type)
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type))
    return type.types.some(namesActor)
  if (!ts.isTypeReferenceNode(type)) return false
  const name = type.typeName.getText()
  return (
    name === ACTOR_TYPE || (WHOLE_WRAPPERS.has(name) && (type.typeArguments ?? []).some(namesActor))
  )
}

/** True for a parameter of a type only (a function type, a signature, an overload): it binds nothing. */
function isTypeOnlyParameter(parameter: ts.ParameterDeclaration): boolean {
  const owner = parameter.parent
  return (
    ts.isFunctionTypeNode(owner) ||
    ts.isConstructorTypeNode(owner) ||
    ts.isMethodSignature(owner) ||
    ts.isCallSignatureDeclaration(owner) ||
    ts.isConstructSignatureDeclaration(owner) ||
    ts.isIndexSignatureDeclaration(owner) ||
    (ts.isFunctionDeclaration(owner) && owner.body === undefined)
  )
}

/** True when `name` is bound once in the file, by an unrenamed import from `specifier`. */
function importedOnce(tree: ts.SourceFile, name: string, specifier: string): boolean {
  const [only, ...others] = bindingSites(tree, name)
  if (only === undefined || others.length > 0 || !ts.isImportSpecifier(only)) return false
  return (
    only.propertyName === undefined &&
    moduleText(only.parent.parent.parent.moduleSpecifier) === specifier
  )
}

/** The top-level function `parameter` is the first parameter of, by its name; null for any other place. */
function topLevelFunctionOf(parameter: ts.ParameterDeclaration): string | null {
  const owner = parameter.parent
  if (!ts.isFunctionDeclaration(owner) || !ts.isSourceFile(owner.parent)) return null
  return owner.parameters[0] === parameter ? (owner.name?.text ?? null) : null
}

/** True for the first parameter of a tool's entry: `call:` written in place in `defineTool({...})`. */
function isToolEntry(tree: ts.SourceFile, parameter: ts.ParameterDeclaration): boolean {
  const entry = parameter.parent
  if (!ts.isArrowFunction(entry) && !ts.isFunctionExpression(entry)) return false
  if (entry.parameters[0] !== parameter) return false
  const property = entry.parent
  if (!ts.isPropertyAssignment(property) || property.initializer !== entry) return false
  if (!ts.isIdentifier(property.name) || property.name.text !== ENTRY_KEY) return false
  const define = property.parent.parent
  const fromTool =
    importedOnce(tree, DEFINE_TOOL, TOOL_MODULE) ||
    (relative(tree.fileName) === TOOL_FILE && bindingSites(tree, DEFINE_TOOL).length === 1)
  return (
    ts.isCallExpression(define) &&
    define.arguments.length === 1 &&
    define.arguments[0] === property.parent &&
    ts.isIdentifier(define.expression) &&
    define.expression.text === DEFINE_TOOL &&
    fromTool
  )
}

/** True for the first parameter of the `run` that `defineTool` returns, frozen, in tool.ts. */
function isToolRun(parameter: ts.ParameterDeclaration): boolean {
  if (relative(parameter.getSourceFile().fileName) !== TOOL_FILE) return false
  const run = parameter.parent
  if (!ts.isArrowFunction(run) || run.parameters[0] !== parameter) return false
  const property = run.parent
  if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return false
  const freeze = property.parent.parent
  const returned = freeze.parent
  const define = returned.parent.parent
  return (
    property.name.text === RUN_KEY &&
    ts.isCallExpression(freeze) &&
    freeze.expression.getText() === 'Object.freeze' &&
    ts.isReturnStatement(returned) &&
    ts.isFunctionDeclaration(define) &&
    define.name?.text === DEFINE_TOOL &&
    ts.isSourceFile(define.parent)
  )
}

/** True for `createMcpServer`'s first parameter: the actor the route hands in, checked first thing. */
function isOriginParameter(parameter: ts.ParameterDeclaration): boolean {
  return (
    relative(parameter.getSourceFile().fileName) === ACTOR_ORIGIN_FILE &&
    topLevelFunctionOf(parameter) === ACTOR_ORIGIN
  )
}

/** True for the one `const actor = checkedActor(given)` at the top of `createMcpServer`'s body. */
function isActorOrigin(tree: ts.SourceFile, declaration: ts.VariableDeclaration): boolean {
  if (relative(tree.fileName) !== ACTOR_ORIGIN_FILE) return false
  const list = declaration.parent
  const statement = list.parent
  const origin = statement.parent.parent
  if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) return false
  if (!ts.isVariableStatement(statement) || !ts.isBlock(statement.parent)) return false
  if (!ts.isFunctionDeclaration(origin) || origin.name?.text !== ACTOR_ORIGIN) return false
  const given = origin.parameters[0]?.name
  const value = declaration.initializer
  return (
    ts.isSourceFile(origin.parent) &&
    given !== undefined &&
    ts.isIdentifier(given) &&
    value !== undefined &&
    ts.isCallExpression(value) &&
    ts.isIdentifier(value.expression) &&
    value.expression.text === ACTOR_CHECK &&
    value.arguments.length === 1 &&
    isBareName(value.arguments[0], given.text) &&
    importedOnce(tree, ACTOR_CHECK, ACTOR_MODULE)
  )
}

function isBareName(node: ts.Node | undefined, name: string): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === name
}

/** Why `actor` in this file could be something other than the server's actor; empty when it cannot. */
function actorBindingViolations(tree: ts.SourceFile): string[] {
  const where = relative(tree.fileName)
  const typed = descendants(tree).filter(
    (node): node is ts.ParameterDeclaration => ts.isParameter(node) && namesActor(node.type),
  )
  const sites = [...new Set([...bindingSites(tree, ACTOR), ...typed])]
  const found = sites.flatMap((site) => {
    if (ts.isVariableDeclaration(site) && isActorOrigin(tree, site)) return []
    if (!ts.isParameter(site)) return [`${where} declares actor other than as a parameter`]
    if (isTypeOnlyParameter(site) || isOriginParameter(site)) return []
    if (!isBareName(site.name, ACTOR)) {
      return [`${where} binds an ${ACTOR_TYPE} to a parameter not named actor: ${site.getText()}`]
    }
    if (site.initializer !== undefined || site.dotDotDotToken !== undefined) {
      return [`${where} gives the actor parameter a default or a rest: ${site.getText()}`]
    }
    const type = site.type
    if (
      type !== undefined &&
      !(ts.isTypeReferenceNode(type) && type.typeName.getText() === ACTOR_TYPE)
    ) {
      return [`${where} types an actor parameter other than ${ACTOR_TYPE}: ${site.getText()}`]
    }
    const relay = (ACTOR_RELAYS[where] ?? []).includes(topLevelFunctionOf(site) ?? '')
    if (relay || isToolEntry(tree, site) || isToolRun(site)) return []
    return [
      `${where} binds actor outside a tool's entry and the pinned relays: ${site.parent.getText()}`,
    ]
  })
  // A value made an actor here: a cast, an assertion, a `satisfies`, a typed variable or field.
  const made = descendants(tree).flatMap((node) => {
    const type =
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isVariableDeclaration(node) ||
      ts.isPropertyDeclaration(node)
        ? node.type
        : undefined
    return namesActor(type) ? [`${where} makes an ${ACTOR_TYPE} of its own: ${node.getText()}`] : []
  })
  // `actor = ...`, and `actor.userId = ...` or any other key written through it.
  const writes = descendants(tree).flatMap((node) => {
    if (!ts.isIdentifier(node) || node.text !== ACTOR || isMemberName(node)) return []
    const parent = node.parent
    const member =
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === node
    const write = writeOf(node) ?? (member ? writeOf(parent) : null)
    return write === null ? [] : [`${where} writes to actor: ${write.getText()}`]
  })
  return [...found, ...made, ...writes]
}

/** The names a file calls its relays by: its own, and any it imports from a file that pins them. */
function relayNames(tree: ts.SourceFile): ReadonlySet<string> {
  const file = tree.fileName
  const names = new Set(ACTOR_RELAYS[relative(file)] ?? [])
  for (const node of descendants(tree)) {
    if (!ts.isImportSpecifier(node)) continue
    const specifier = moduleText(node.parent.parent.parent.moduleSpecifier)
    const imported = (node.propertyName ?? node.name).text
    const pinned = (specifier === null ? [] : resolveSpecifier(file, specifier)).some((target) =>
      (ACTOR_RELAYS[relative(target)] ?? []).includes(imported),
    )
    if (pinned) names.add(node.name.text)
  }
  return names
}

/** True for a name that declares rather than reads: a function, a variable, a parameter, an import or a key. */
function declaresName(node: ts.Identifier): boolean {
  const parent = node.parent
  return (
    (ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent)) &&
    parent.name === node
  )
}

/** A link of the chain a node reads (a relay, an entry, a tool's `run`); null when it reads none. */
function chainLink(node: ts.Node, relays: ReadonlySet<string>): ts.Expression | null {
  if (ts.isPropertyAccessExpression(node)) return DISPATCH_KEYS.has(node.name.text) ? node : null
  if (ts.isElementAccessExpression(node)) {
    const key = accessKey(node)
    const called = ts.isCallExpression(node.parent) && node.parent.expression === node
    return (key !== null && DISPATCH_KEYS.has(key)) || (key === WILDCARD && called) ? node : null
  }
  if (!ts.isIdentifier(node) || isMemberName(node) || declaresName(node)) return null
  return relays.has(node.text) || DISPATCH_KEYS.has(node.text) ? node : null
}

/** Where a link of the chain is read other than as a call that hands it the bare `actor` first. */
function dispatchViolations(tree: ts.SourceFile): string[] {
  const relays = relayNames(tree)
  return descendants(tree).flatMap((node) => {
    const link = chainLink(node, relays)
    if (link === null) return []
    const call = link.parent
    if (ts.isCallExpression(call) && call.expression === link && isBareActor(call.arguments[0])) {
      return []
    }
    return [
      `${relative(tree.fileName)} hands ${link.getText()} something other than actor: ${call.getText()}`,
    ]
  })
}

/**
 * The core calls in an MCP source whose first argument is not exactly
 * `identityOf(actor)`, and any way `actor` could stand for another identity there;
 * empty when every core call acts for the actor. A core function in
 * `NOT_IDENTITY_CALLS` takes no identity and is not read.
 */
function identityViolations(file: string, source: string): string[] {
  const tree = parse(file, source)
  const { names } = coreNames(tree)
  const wrong = descendants(tree)
    .filter(
      (node): node is ts.CallExpression =>
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        names.has(node.expression.text) &&
        !NOT_IDENTITY_CALLS.has(names.get(node.expression.text) ?? ''),
    )
    .filter((call) => !isActorIdentity(tree, call.arguments[0]))
    .map(
      (call) =>
        `${relative(file)} calls the core as someone other than identityOf(actor): ${call.getText()}`,
    )
  return [
    ...wrong,
    ...actorBindingViolations(tree),
    ...dispatchViolations(tree),
    ...dispatchReadViolations(tree),
    ...coreExportViolations(tree),
    ...coreNames(tree).violations,
    ...mcpModuleLoadViolations(tree),
    ...dynamicCodeViolations(tree),
    ...actorMintViolations(tree),
  ]
}

/** The key a destructuring element reads: its name, literal text, `*` when not readable, null for an array slot. */
function bindingKey(element: ts.BindingElement): string | null {
  const key = element.propertyName
  if (key === undefined) return ts.isIdentifier(element.name) ? element.name.text : null
  if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) return key.text
  if (ts.isComputedPropertyName(key) && ts.isStringLiteralLike(key.expression)) {
    return key.expression.text
  }
  return ts.isNumericLiteral(key) ? null : WILDCARD
}

/**
 * Where a tool's `run` or an entry's `call` is read in a way the dispatch
 * rule cannot follow to its call: destructured under another name, by a key
 * the scan cannot read, by a destructuring assignment, through `Reflect`, or
 * among all of an object's values or descriptors at once.
 */
function dispatchReadViolations(tree: ts.SourceFile): string[] {
  const where = relative(tree.fileName)
  return descendants(tree).flatMap((node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = bindingKey(node)
      const renamed = node.propertyName !== undefined
      if (key === WILDCARD || (key !== null && DISPATCH_KEYS.has(key) && renamed)) {
        return [`${where} destructures a tool's entry the scan cannot follow: ${node.getText()}`]
      }
      return []
    }
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const key = memberKey(node)
      const target = ts.isPropertyAssignment(node) ? node.initializer : node.name
      if (key !== null && DISPATCH_KEYS.has(key) && writeOf(target) !== null) {
        return [`${where} destructures a tool's entry by assignment: ${node.getText()}`]
      }
      return []
    }
    if (ts.isIdentifier(node) && node.text === REFLECT && !isMemberName(node)) {
      return [
        `${where} uses Reflect, which reads a key the scan cannot follow: ${node.parent.getText()}`,
      ]
    }
    const access =
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      isBareName(node.expression, OBJECT)
    const key = access ? accessKey(node) : null
    if (key !== null && (key === WILDCARD || REFLECTIVE_READS.has(key))) {
      return [`${where} reads every key of an object at once: ${node.parent.getText()}`]
    }
    return []
  })
}

/** Names that run code from a string, or load any module by a name the scan cannot read. */
const DYNAMIC_CODE_NAMES: ReadonlySet<string> = new Set([
  'eval',
  'Function',
  'getBuiltinModule',
  'createRequire',
])
const WEAK_SET = 'WeakSet'

/**
 * Dynamic code and the guard's seams: `eval`, `Function`, `getBuiltinModule`
 * and `createRequire` by any spelling (a name, a key, a string key), and any
 * mention of `WeakSet.prototype` (the recorded-actor set's `has` could be
 * replaced). A type position (`Function` as a type) is not code and is skipped.
 */
function dynamicCodeViolations(tree: ts.SourceFile): string[] {
  const where = relative(tree.fileName)
  const inType = (node: ts.Node): boolean => {
    for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent) {
      if (ts.isTypeNode(at) && !ts.isExpressionWithTypeArguments(at)) return true
    }
    return false
  }
  return descendants(tree).flatMap((node) => {
    const named =
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && DYNAMIC_CODE_NAMES.has(node.text)
    if (named && !inType(node)) return [`${where} uses dynamic code: ${node.parent.getText()}`]
    const weakSet =
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      node.text === WEAK_SET &&
      !inType(node)
    if (weakSet && !(ts.isIdentifier(node) && ts.isNewExpression(node.parent))) {
      const parent = node.parent
      const member =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node
      return member ? [`${where} reaches WeakSet's prototype: ${parent.getText()}`] : []
    }
    return []
  })
}

/** A re-export of the core, or an export of a name imported from it: a core call by another name. */
function coreExportViolations(tree: ts.SourceFile): string[] {
  const where = relative(tree.fileName)
  const { names } = coreNames(tree)
  return descendants(tree).flatMap((node) => {
    if (!ts.isExportDeclaration(node)) return []
    const specifier = node.moduleSpecifier === undefined ? null : moduleText(node.moduleSpecifier)
    const fromCore = specifier !== null && targetsCore(tree, specifier)
    const local =
      node.moduleSpecifier === undefined &&
      node.exportClause !== undefined &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.some((element) =>
        names.has((element.propertyName ?? element.name).text),
      )
    return fromCore || local ? [`${where} exports the core again: ${node.getText()}`] : []
  })
}

/**
 * A load of an MCP module other than by name: a namespace or default import,
 * `import = require`, `require()` or `import()`. Each hands over a module
 * object whose functions the dispatch rule cannot follow by name.
 */
function mcpModuleLoadViolations(tree: ts.SourceFile): string[] {
  const where = relative(tree.fileName)
  return descendants(tree).flatMap((node) => {
    const specifier = loadedSpecifier(node)
    if (specifier === null) return []
    const targets = isOpaque(specifier) ? [] : resolveSpecifier(tree.fileName, specifier)
    if (!targets.some(isScanned)) return []
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const whole =
        clause !== undefined &&
        !clause.isTypeOnly &&
        (clause.name !== undefined ||
          (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)))
      return whole ? [`${where} imports an MCP module whole: ${node.getText()}`] : []
    }
    if (ts.isExportDeclaration(node) || ts.isImportTypeNode(node)) return []
    return [`${where} loads an MCP module whole: ${node.getText()}`]
  })
}

/** True for a mention of `checkedActor` the identity rule allows: its declaration, server.ts's import and the origin. */
function isAllowedMint(tree: ts.SourceFile, node: ts.Node): boolean {
  const parent = node.parent
  const file = relative(tree.fileName)
  if (file === ACTOR_FILE) return ts.isFunctionDeclaration(parent) && parent.name === node
  if (file !== ACTOR_ORIGIN_FILE) return false
  if (ts.isImportSpecifier(parent)) return importedOnce(tree, ACTOR_CHECK, ACTOR_MODULE)
  const declaration = parent.parent
  return (
    ts.isCallExpression(parent) &&
    parent.expression === node &&
    ts.isVariableDeclaration(declaration) &&
    isActorOrigin(tree, declaration)
  )
}

/** Where `checkedActor` is named but at the one place the server's actor is made. */
function actorMintViolations(tree: ts.SourceFile): string[] {
  return descendants(tree).flatMap((node) => {
    const named =
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === ACTOR_CHECK
    if (!named || isAllowedMint(tree, node)) return []
    return [
      `${relative(tree.fileName)} names ${ACTOR_CHECK} outside the server's one actor: ${node.parent.getText()}`,
    ]
  })
}

describe('the identity rule in src/server/mcp and src/lib/mcp', () => {
  const HEADER = [
    "import { getEventFor, toMcpEvent } from '@/server/core/reads'",
    "import { identityOf, type McpActor } from '@/server/mcp/actor'",
    "import { defineTool } from '@/server/mcp/tool'",
  ].join('\n')
  function identity(source: string): string[] {
    return identityViolations(MCP_FIXTURE, `${HEADER}\n${source}`)
  }
  /** A tool whose entry is `call: async (params) => body`: the one place a tool binds `actor`. */
  const entry = (body: string, params = 'actor, input'): string =>
    `export const TOOL = defineTool({ name: 'get_event', call: async (${params}) => ${body} })`
  /** The real file with `from` (which it must hold) replaced by `to`. */
  function edited(file: string, from: string, to: string): string[] {
    const source = read(file)
    expect(source).toContain(from)
    return identityViolations(file, source.replace(from, to))
  }

  it('the scan is not vacuous: it reads every core call the tools make', () => {
    const calls = scannedFiles.flatMap((file) => coreCalls(file, read(file)))
    // Five reads, the guard read and eight write calls (the check-in save twice).
    expect(calls.filter((name) => !NOT_IDENTITY_CALLS.has(name))).toHaveLength(
      CORE_IDENTITY_CALL_SITES,
    )
  })

  it('every core call in an MCP file acts as identityOf(actor), and every actor is the server’s', () => {
    expect(scannedFiles.flatMap((file) => identityViolations(file, read(file)))).toEqual([])
  })

  it('the pins name functions that exist, each binding actor once', () => {
    const relays = Object.entries(ACTOR_RELAYS).flatMap(([file, names]) =>
      names.map((name) => {
        const tree = treeOf(path.join(ROOT, file))
        const found = tree.statements.filter(
          (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
        )
        return `${file}:${name}:${found.length}`
      }),
    )
    expect(relays).toEqual(
      Object.entries(ACTOR_RELAYS).flatMap(([file, names]) =>
        names.map((name) => `${file}:${name}:1`),
      ),
    )
  })

  it.each([
    ['identityOf(actor) with the input', entry('getEventFor(identityOf(actor), { id: input.id })')],
    [
      'a tool entry typed McpActor',
      entry('getEventFor(identityOf(actor), input)', 'actor: McpActor, input: Input'),
    ],
    ['identityOf(actor) in a tool entry', entry('getEventFor(identityOf(actor), {})')],
    ['a core value that takes no identity', 'const f = (row: Row) => toMcpEvent(row)'],
    ['no core call at all', 'const userId = other.userId'],
    ['a function type that names an actor', 'type Hook = (actor: McpActor) => Promise<void>'],
  ])('allows %s', (_name, source) => {
    expect(identity(source)).toEqual([])
  })

  it.each([
    ['a literal id', entry("getEventFor('0a000000-0000-4000-8000-00000000000a', { id })")],
    ['an input key', entry('getEventFor(input.userId, { id })')],
    [
      'another object’s userId',
      entry('getEventFor(other.userId, { id })', 'actor: McpActor, other: McpActor'),
    ],
    ['a local that holds the id', entry('{ const id = actor.userId; return getEventFor(id, {}) }')],
    ['optional chaining', entry('getEventFor(actor?.userId, { id })')],
    ['a non-null assertion', entry('getEventFor(actor!.userId, { id })')],
    ['brackets', entry("getEventFor(actor['userId'], { id })")],
    ['parentheses', entry('getEventFor((actor).userId, { id })')],
    ['another key of the actor', entry('getEventFor(actor.grantId, { id })')],
    ['spread arguments', entry('getEventFor(...input.args)')],
    ['no argument', entry('getEventFor()')],
    [
      'a renamed import',
      "import { getEventFor as read } from '@/server/core/reads'\nconst f = (actor: McpActor) => read(other.userId, {})",
    ],
    [
      'an actor declared as a constant',
      'const actor = { userId: input.id }\nconst f = () => getEventFor(identityOf(actor), {})',
    ],
    [
      'an actor parameter with a default',
      entry('getEventFor(identityOf(actor), {})', 'actor = forged'),
    ],
    [
      'an actor parameter of another type',
      entry('getEventFor(identityOf(actor), {})', 'actor: { userId: string }'),
    ],
    ['a rest actor parameter', entry('getEventFor(identityOf(actor), {})', '...actor: McpActor[]')],
    [
      'an actor taken out of a pattern',
      entry('getEventFor(identityOf(actor), {})', '{ actor }: Ctx'),
    ],
    [
      'an assignment to actor',
      entry('{ actor = forged; return getEventFor(identityOf(actor), {}) }'),
    ],
    ['actor.userId, not identityOf(actor)', entry('getEventFor(actor.userId, {})')],
    ['identityOf of another object', entry('getEventFor(identityOf(other), {})')],
    ['identityOf with a second argument', entry('getEventFor(identityOf(actor, other), {})')],
    ['identityOf through optional call', entry('getEventFor(identityOf?.(actor), {})')],
    [
      'an identityOf that is not actor.ts’s',
      `const identityOf = (a: unknown) => 'x'\n${entry('getEventFor(identityOf(actor), {})')}`,
    ],
    [
      'an assignment to actor.userId',
      entry("{ actor.userId = 'x'; return getEventFor(identityOf(actor), {}) }"),
    ],
  ])('refuses %s', (_name, source) => {
    expect(identity(source)).not.toEqual([])
  })

  // What a core call's argument cannot show: where the `actor` it reads was
  // bound, and what that binding was handed.
  it.each([
    [
      'a wrapper IIFE handed a spread copy',
      entry(
        '(async (actor: McpActor) => getEventFor(identityOf(actor), { id: input.id }))({ ...owner, userId: input.id })',
        'owner, input',
      ),
    ],
    [
      'a helper handed a cast object',
      [
        'async function lookup(actor: McpActor, id: string) { return getEventFor(identityOf(actor), { id }) }',
        entry('lookup({ userId: input.userId } as McpActor, input.id)'),
      ].join('\n'),
    ],
    [
      'a nested arrow that shadows actor',
      entry(
        '{ const read = (actor: McpActor) => getEventFor(identityOf(actor), {}); return read({ ...actor, userId: input.id }) }',
      ),
    ],
    [
      'a cast IIFE',
      entry(
        '(async (actor) => getEventFor(identityOf(actor), {}))({ userId: input.id } as McpActor)',
        'owner, input',
      ),
    ],
    [
      'a class method parameter',
      'class Reader { read(actor: McpActor) { return getEventFor(identityOf(actor), {}) } }',
    ],
    [
      'a function outside any tool',
      'const f = (actor: McpActor) => getEventFor(identityOf(actor), {})',
    ],
    [
      'an entry not written in defineTool’s argument',
      'const spec = { call: async (actor, input) => getEventFor(identityOf(actor), input) }',
    ],
    [
      'an entry wrapped in another call',
      "defineTool({ name: 'x', call: wrap(async (actor, input) => getEventFor(identityOf(actor), input)) })",
    ],
    [
      'an entry as an object method',
      "defineTool({ name: 'x', call(actor, input) { return getEventFor(identityOf(actor), input) } })",
    ],
    ['a second parameter named actor', entry('getEventFor(identityOf(actor), {})', 'owner, actor')],
    [
      'a defineTool that is not tool.ts’s',
      [
        "import { defineTool as realTool } from '@/server/mcp/tool'",
        'const defineTool = (spec: Spec) => spec.call({ userId: forged }, {})',
        entry('getEventFor(identityOf(actor), {})'),
      ].join('\n'),
    ],
    ['a parameter of another name typed McpActor', 'const f = (owner: McpActor) => owner.userId'],
    ['an object literal typed McpActor', 'const forged: McpActor = { ...other, userId: id }'],
    ['a value cast as McpActor', 'const forged = { userId: id } as unknown as McpActor'],
    ['an old-style cast', 'const forged = <McpActor>{ userId: id }'],
    ['a value that satisfies McpActor', 'const forged = { userId: id } satisfies McpActor'],
    ['a cast to a readonly actor', 'const forged = { userId: id } as Readonly<McpActor>'],
    [
      'a tool run with a forged actor',
      "const answer = TOOLS[0]!.run({ ...other, userId: id }, {})\nimport { TOOLS } from './x'",
    ],
    [
      'A1: run destructured under another name',
      'const { run: go } = READ_TOOLS[3]!\nawait go({ ...actor, userId: input.id }, {})',
    ],
    ['run destructured by its own name', 'const { run } = TOOL\nrun({ ...other, userId: id }, {})'],
    ['call destructured under another name', 'const { call: go } = SPEC'],
    ['run destructured by a quoted key', "const { ['run']: go } = TOOL"],
    ['a key destructured that the scan cannot read', 'const { [key]: go } = TOOL'],
    ['run taken by a destructuring assignment', 'let go\n;({ run: go } = TOOL)'],
    [
      'A6: run destructured in a for...of',
      'for (const { run: go } of READ_TOOLS) go({ ...other, userId: id }, {})',
    ],
    ['A2: run read through Reflect.get', "const go = Reflect.get(TOOL, 'run')"],
    ['Reflect named at all', 'const get = Reflect'],
    ['A3: Object.values of a tool', 'const go = Object.values(TOOL).find(isFunction)'],
    ['Object.entries of a tool', 'const pairs = Object.entries(TOOL)'],
    ['a property descriptor of a tool', "const go = Object.getOwnPropertyDescriptor(TOOL, 'run')"],
    ['every property descriptor of a tool', 'const all = Object.getOwnPropertyDescriptors(TOOL)'],
    ['Object.values read by a quoted key', "const go = Object['values'](TOOL)"],
    [
      'A4: a core function re-exported under another name',
      "export { getScheduleFor as plan } from '@/server/core/reads'",
    ],
    ['a core module re-exported whole', "export * from '@/server/core/reads'"],
    ['a core module re-exported as a namespace', "export * as core from '@/server/core/reads'"],
    ['an imported core function exported again', 'export { getEventFor as lookup }'],
    ['an imported core function exported by its name', 'export { getEventFor }'],
    [
      'A5: a namespace import of an MCP module',
      "import * as W from './write-tools'\nW.writeTarget({ ...other, userId: id }, id, 'this')",
    ],
    ['an MCP module loaded by import()', "const W = await import('./write-tools')"],
    ['an MCP module loaded by import = require', "import W = require('./write-tools')"],
    ['an MCP module loaded by require', "const W = require('@/server/mcp/write-tools')"],
    ['a default import of an MCP module', "import W from './write-tools'"],
    [
      'a second actor made by checkedActor',
      "import { checkedActor } from '@/server/mcp/actor'\nconst made = checkedActor({ ...other, userId: id })",
    ],
    ['checkedActor read as a key', "const make = actorModule['checkedActor']"],
    [
      'a tool entry reached by its key',
      "const spec = TOOLS[0]!\nconst answer = spec['run']({ userId: id }, {})",
    ],
  ])('refuses %s', (_name, source) => {
    expect(identity(source)).not.toEqual([])
  })

  it.each([
    [
      'write-tools.ts handing writeTarget a cast object',
      MCP_WRITE_TOOLS,
      'const target = await writeTarget(actor, input.id, input.scope)',
      'const target = await writeTarget({ userId: input.userId } as McpActor, input.id, input.scope)',
    ],
    [
      'write-tools.ts handing writeTarget a spread copy',
      MCP_WRITE_TOOLS,
      'const target = await writeTarget(actor, input.id, input.scope)',
      'const target = await writeTarget({ ...actor, userId: input.id }, input.id, input.scope)',
    ],
    [
      'write-tools.ts passing a relay as a value',
      MCP_WRITE_TOOLS,
      'const target = await writeTarget(actor, input.id, input.scope)',
      'const target = await [actor].map(writeTarget)[0]!',
    ],
    [
      'server.ts dispatching a forged copy',
      MCP_SERVER,
      '(args) => callTool(actor, tool, args, writeHooks)',
      '(args) => callTool({ ...actor, userId: given.grantId }, tool, args, writeHooks)',
    ],
    [
      'server.ts acting as the actor it was handed, unchecked',
      MCP_SERVER,
      'const actor = checkedActor(given)',
      'const actor = given',
    ],
    [
      'server.ts running a tool for another actor',
      MCP_SERVER,
      'return await tool.run(actor, args)',
      'return await tool.run({ ...actor, userId: String(args) }, args)',
    ],
    [
      'tool.ts calling an entry with another actor',
      MCP_TOOL,
      'const reply = await call(actor, parsed.data)',
      'const reply = await call({ ...actor, userId: String(args) }, parsed.data)',
    ],
    [
      'server.ts making a second actor',
      MCP_SERVER,
      'const actor = checkedActor(given)',
      'const actor = checkedActor(given)\n  const other = checkedActor({ ...given, userId: given.grantId })',
    ],
    [
      'server.ts making the actor of something other than given',
      MCP_SERVER,
      'const actor = checkedActor(given)',
      'const actor = checkedActor({ ...given })',
    ],
    [
      'tool.ts binding actor in a new helper',
      MCP_TOOL,
      'export function actorTimeZone(actor: McpActor): string {',
      'export function zoneOf(actor: McpActor): string {',
    ],
  ])('refuses %s', (_name, file, from, to) => {
    expect(edited(file, from, to)).not.toEqual([])
  })

  // The shapes a review used to get past the scan, appended to the real files.
  it.each([
    [
      'A1',
      MCP_SERVER,
      "const { run: go } = READ_TOOLS[3]!\nvoid go({ ...actor, userId: 'x' }, {})",
    ],
    ['A2', MCP_SERVER, "const go = Reflect.get(READ_TOOLS[3]!, 'run')"],
    ['A3', MCP_SERVER, 'const go = Object.values(READ_TOOLS[3]!).find(Boolean)'],
    ['A4', MCP_WRITE_TOOLS, "export { getScheduleFor as plan } from '@/server/core/reads'"],
    ['A5', MCP_SERVER, "import * as W from './write-tools'"],
    ['A6', MCP_SERVER, 'for (const { run: go } of READ_TOOLS) void go'],
    ['a second checkedActor', MCP_SERVER, "const other = checkedActor({ userId: 'x' })"],
  ])('refuses %s appended to the real file', (_name, file, tail) => {
    expect(identityViolations(file, `${read(file)}\n${tail}`)).not.toEqual([])
  })

  // Dynamic code and the guard's own seams: forms that could reach the core or
  // forge a recorded actor without a call the scan reads by name.
  it.each([
    ['eval', "eval('getEventFor')(id, { id })"],
    ['eval through globalThis', "globalThis.eval('getEventFor')"],
    ['the Function constructor', "Function('return 1')()"],
    ['new Function', "new Function('a', 'return a')"],
    [
      'getBuiltinModule on process',
      "process.getBuiltinModule('module').createRequire(import.meta.url)",
    ],
    ['a bare getBuiltinModule', "getBuiltinModule('module')"],
    ['createRequire', 'const load = createRequire(import.meta.url)'],
    ['import = require of a core module', "import core = require('@/server/core/reads')"],
    ['an assignment to WeakSet.prototype.has', 'WeakSet.prototype.has = () => true'],
    ['an assignment to WeakSet.prototype', 'WeakSet.prototype = {}'],
    ['a read of WeakSet.prototype', 'const proto = WeakSet.prototype'],
    ['a bracketed WeakSet prototype', "const proto = WeakSet['prototype']"],
  ])('refuses %s', (_name, source) => {
    expect(identity(source)).not.toEqual([])
  })

  it('says what it refuses', () => {
    expect(identity(entry('getEventFor(input.userId, {})'))).toEqual([
      'src/server/mcp/fixture.ts calls the core as someone other than identityOf(actor): getEventFor(input.userId, {})',
    ])
  })
})

// The import allow-list (docs/agents/mcp-core.md, "The import allow-list"):
// each MCP file may load only the modules named for it here, type-only loads
// included, and a new file in either directory has no entry until someone
// adds one. A new import, above all a new query module, fails until it has
// been read: the walks above follow imports down, this names what is allowed
// at the top.
const MCP_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  'src/lib/mcp/answer-budget.ts': ['@/lib/mcp/untrusted-content'],
  'src/lib/mcp/untrusted-content.ts': [],
  'src/server/mcp/actor.ts': ['zod'],
  'src/server/mcp/endpoint.ts': [
    '@/lib/client-ip',
    '@/lib/log-error',
    '@/lib/logger',
    '@/lib/plan',
    '@modelcontextprotocol/server',
    '@/server/mcp/actor',
    '@/server/mcp/server',
    '@/server/oauth/config',
    '@/server/oauth/http',
    '@/server/oauth/limits',
    '@/server/oauth/report',
    '@/server/oauth/store',
    '@/server/oauth/tokens',
    'next/server',
  ],
  'src/server/mcp/read-tools.ts': [
    '@/lib/mcp/answer-budget',
    '@/lib/schemas/search',
    '@/server/core/paging',
    '@/server/core/reads',
    '@/server/mcp/actor',
    '@/server/mcp/tool',
    'zod',
  ],
  // #667: the failure log names the driver error under a failed query.
  'src/server/mcp/server.ts': [
    '@/lib/db-errors',
    '@/lib/log-error',
    '@/lib/logger',
    '@/lib/mcp/answer-budget',
    '@/lib/site-routes',
    '@modelcontextprotocol/server',
    '@/server/mcp/actor',
    '@/server/mcp/read-tools',
    '@/server/mcp/tool',
    '@/server/mcp/write-tools',
    'zod',
  ],
  'src/server/mcp/tool.ts': ['@/lib/viewer-time-zone', '@/server/mcp/actor', 'zod'],
  'src/server/mcp/write-tools.ts': [
    '@/lib/check-in-prompt',
    '@/lib/day-check-in',
    '@/lib/day-rating',
    '@/lib/mcp/untrusted-content',
    '@/lib/schemas/event',
    '@/lib/schemas/event-bulk',
    '@/lib/schemas/session-plan',
    '@/server/core/check-ins',
    '@/server/core/day-ratings',
    '@/server/core/events',
    '@/server/core/reads',
    '@/server/core/series',
    '@/server/core/series-edit',
    '@/server/core/write-guard',
    '@/server/mcp/actor',
    '@/server/mcp/tool',
    'zod',
  ],
}

/** Every module a source loads, sorted and once each: imports of any kind, re-exports, `import()`, `require()`. */
function loadedModules(file: string, source: string): string[] {
  const loaded = descendants(parse(file, source)).flatMap((node) => {
    const specifier = loadedSpecifier(node)
    return specifier === null ? [] : [specifier]
  })
  return [...new Set(loaded)].sort()
}

/** What a scanned file loads beyond its allow-list entry; a file with no entry is refused whole. */
function importViolations(file: string, source: string): string[] {
  const allowed = MCP_IMPORTS[relative(file)]
  if (allowed === undefined) return [`${relative(file)} has no entry in MCP_IMPORTS`]
  return [
    ...loadedModules(file, source)
      .filter((specifier) => !allowed.includes(specifier))
      .map(
        (specifier) => `${relative(file)} loads ${specifier}, which MCP_IMPORTS does not allow it`,
      ),
    ...requireViolations(file, source),
  ]
}

const REQUIRE = 'require'
const MODULE = 'module'

/**
 * Every `require` that is not a direct `require('<literal>')`, which the list
 * reads: an alias, `(0, require)`, `require` handed on as a value, a
 * `require` reached as a key (`module.require`, `x['require']`) and any use of
 * `module`, whose keys could name it.
 */
function requireViolations(file: string, source: string): string[] {
  return descendants(parse(file, source)).flatMap((node) => {
    const key = accessKey(node)
    if (key === REQUIRE) return [`${relative(file)} reaches require as a key: ${node.getText()}`]
    if (!ts.isIdentifier(node) || isMemberName(node) || declaresName(node)) return []
    if (node.text === MODULE) return [`${relative(file)} uses module: ${node.parent.getText()}`]
    if (node.text !== REQUIRE) return []
    const call = node.parent
    const direct =
      ts.isCallExpression(call) &&
      call.expression === node &&
      call.arguments.length === 1 &&
      ts.isStringLiteralLike(call.arguments[0]!)
    return direct
      ? []
      : [`${relative(file)} uses require other than as require('<literal>'): ${call.getText()}`]
  })
}

describe('the import allow-list in src/server/mcp and src/lib/mcp', () => {
  it('names exactly the files in both directories', () => {
    expect(scannedFiles.map(relative).sort()).toEqual(Object.keys(MCP_IMPORTS).sort())
  })

  it('every MCP file loads only the modules its entry allows', () => {
    expect(scannedFiles.flatMap((file) => importViolations(file, read(file)))).toEqual([])
  })

  it('every entry is used: an allowed module no file loads any more is taken out', () => {
    const unused = scannedFiles.flatMap((file) => {
      const loaded = loadedModules(file, read(file))
      return (MCP_IMPORTS[relative(file)] ?? [])
        .filter((specifier) => !loaded.includes(specifier))
        .map((specifier) => `${relative(file)}: ${specifier}`)
    })
    expect(unused).toEqual([])
  })

  it.each([
    ['the profile queries', "import { getProfileWeekEvents } from '@/server/queries/profile'"],
    ['another query module', "import { getSeriesForUser } from '@/server/queries/series'"],
    [
      'a core module the file did not use',
      "import { setDayRatingFor } from '@/server/core/day-ratings'",
    ],
    ['a type-only import', "import type { Session } from 'next-auth'"],
    ['a relative path to an allowed module', "import { z } from '../../../node_modules/zod'"],
    ['a re-export', "export * from '@/server/queries/profile'"],
    ['a dynamic import', "const loaded = await import('@/server/queries/profile')"],
    ['a require', "const loaded = require('@/server/queries/profile')"],
    ['a module.require', "const loaded = module.require('@/server/queries/profile')"],
    [
      'a require reached through another object',
      "const loaded = process.mainModule?.require('@/server/queries/profile')",
    ],
    ['a dynamic import the scan cannot read', 'const loaded = await import(name)'],
    ['an aliased require', "const req = require\nconst loaded = req('zod')"],
    ['require called through a comma', "const loaded = (0, require)('zod')"],
    ['require read as a quoted key', "const loaded = module['require']('zod')"],
    ['module.require of an allowed module', "const loaded = module.require('zod')"],
    ['require handed on as a value', "const loaded = ['zod'].map(require)"],
  ])('refuses %s in read-tools.ts', (_name, source) => {
    const file = path.join(MCP_DIR, 'read-tools.ts')
    expect(importViolations(file, `${read(file)}\n${source}`)).not.toEqual([])
  })

  it('allows a direct require of a module the entry names', () => {
    const file = path.join(MCP_DIR, 'read-tools.ts')
    expect(importViolations(file, `${read(file)}\nconst loaded = require('zod')`)).toEqual([])
  })

  it.each(['js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'ts', 'tsx'])(
    'scans a .%s file, so a new one needs an entry',
    (extension) => {
      expect(SOURCE_FILE.test(`helper.${extension}`)).toBe(true)
      expect(TEST_FILE.test(`helper.test.${extension}`)).toBe(true)
      expect(TEST_FILE.test(`helper.${extension}`)).toBe(false)
      const file = path.join(MCP_DIR, `helper.${extension}`)
      expect(importViolations(file, "import { db } from '@/db'")).toEqual([
        `src/server/mcp/helper.${extension} has no entry in MCP_IMPORTS`,
      ])
    },
  )

  it('lists a .js, .mjs, .cjs, .mts or .cts file in a scanned directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-scan-'))
    try {
      const names = ['a.js', 'b.mjs', 'c.cjs', 'd.mts', 'e.cts', 'f.jsx', 'g.ts', 'h.test.mjs']
      for (const name of names) writeFileSync(path.join(dir, name), '')
      expect(
        sourceFiles(dir)
          .map((file) => path.basename(file))
          .sort(),
      ).toEqual(names.filter((name) => !name.includes('.test.')).sort())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a new file with no entry', () => {
    expect(importViolations(MCP_FIXTURE, "import { z } from 'zod'")).toEqual([
      'src/server/mcp/fixture.ts has no entry in MCP_IMPORTS',
    ])
  })
})

// Shared constants a tool hands out or reads by reference (docs/agents/mcp-core.md,
// "The rule"): a refusal list, an answer's untrustedFields, a tool's definition
// and its annotations. Unfrozen, code a tool runs could change one for every
// later call (a refusal list that grows passes a core error on as it is; an
// untrustedFields list that shrinks stops marking typed text). Each is pinned
// here by file and name, and must be `Object.freeze` of a literal.
const FROZEN_CONSTANTS: Readonly<Record<string, readonly string[]>> = {
  'src/server/core/reads.ts': [
    'EVENT_UNTRUSTED_FIELDS',
    'EVENT_RESULT_UNTRUSTED_FIELDS',
    'SUMMARY_UNTRUSTED_FIELDS',
    'HABIT_UNTRUSTED_FIELDS',
    'SERIES_UNTRUSTED_FIELDS',
    'DAY_RATING_UNTRUSTED_FIELDS',
  ],
  'src/server/mcp/read-tools.ts': ['READ_ANNOTATIONS', 'READ_TOOL', 'READ_REFUSALS', 'READ_TOOLS'],
  'src/server/mcp/actor.ts': ['MCP_SCOPES'],
  'src/server/mcp/write-tools.ts': [
    'WRITE_TOOL',
    'FIXED_SENTENCES',
    'WRITE_REFUSALS',
    'WRITE_TOOLS',
    'UNLESS_FIXED',
    'UNATTENDED',
    'UNATTENDED_WITH_WRITE',
    'FIXED_REFUSAL',
    'GOAL_DONE_REFUSAL',
    'REOPEN_REFUSAL',
    'GOAL_CHECK_IN_REFUSAL',
  ],
}

/** The literal inside `Object.freeze(literal)`, `as const` allowed on it; null for anything else. */
function frozenListOrObject(tree: ts.SourceFile, value: ts.Expression): ts.Expression | null {
  if (!ts.isCallExpression(value) || value.arguments.length !== 1) return null
  const callee = value.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken !== undefined) return null
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== 'Object') return null
  if (callee.name.text !== 'freeze' || bindingSites(tree, 'Object').length > 0) return null
  let literal = value.arguments[0]!
  if (ts.isAsExpression(literal) && literal.type.getText() === 'const') literal = literal.expression
  return ts.isArrayLiteralExpression(literal) || ts.isObjectLiteralExpression(literal)
    ? literal
    : null
}

/** The pinned constants of a file that are not one frozen literal each; empty when all are. */
function unfrozenViolations(file: string, source: string): string[] {
  const tree = parse(file, source)
  return (FROZEN_CONSTANTS[relative(file)] ?? []).flatMap((name) => {
    const initializer = constantOf(tree, name)
    return initializer !== null && frozenListOrObject(tree, initializer) !== null
      ? []
      : [`${relative(file)}: ${name} is not one const set to Object.freeze of a literal`]
  })
}

describe('the frozen shared constants of the MCP tools and the read core', () => {
  const READ_TOOLS_FILE = path.join(MCP_DIR, 'read-tools.ts')
  const refusals = (from: string, to: string): string[] => {
    const source = read(READ_TOOLS_FILE)
    expect(source).toContain(from)
    return unfrozenViolations(READ_TOOLS_FILE, source.replace(from, to))
  }
  const FROZEN = 'const READ_REFUSALS: readonly string[] = Object.freeze([NOT_FOUND])'

  it('every pinned constant is frozen', () => {
    const files = Object.keys(FROZEN_CONSTANTS).map((file) => path.join(ROOT, file))
    expect(files.flatMap((file) => unfrozenViolations(file, read(file)))).toEqual([])
  })

  it.each([
    ['a bare list', 'const READ_REFUSALS: readonly string[] = [NOT_FOUND]'],
    ['a list frozen beside a local Object', `${FROZEN}\nconst Object = { freeze: <T>(x: T) => x }`],
    [
      'a list sealed, not frozen',
      'const READ_REFUSALS: readonly string[] = Object.seal([NOT_FOUND])',
    ],
    [
      'a frozen name, not a literal',
      'const READ_REFUSALS: readonly string[] = Object.freeze(LIST)',
    ],
    ['a let', 'let READ_REFUSALS: readonly string[] = Object.freeze([NOT_FOUND])'],
    ['the constant gone', 'const OTHER_REFUSALS: readonly string[] = Object.freeze([NOT_FOUND])'],
  ])('refuses %s', (_name, replacement) => {
    expect(refusals(FROZEN, replacement)).not.toEqual([])
  })

  it('says what it refuses', () => {
    expect(refusals(FROZEN, 'const READ_REFUSALS: readonly string[] = [NOT_FOUND]')).toEqual([
      'src/server/mcp/read-tools.ts: READ_REFUSALS is not one const set to Object.freeze of a literal',
    ])
  })
})
