import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  MUST_BE_SCANNED,
  ROOT,
  SOURCE_FILE,
  SRC,
  TEST_FILE,
  descendants,
  dynamicSpecifier,
  hasModifier,
  isOpaque,
  moduleText,
  parse,
  resolveSpecifier,
  type FunctionNode,
} from './support/source-scan'

// Gear is OWNER-ONLY (docs/agents/gear.md): it is never in a friend, profile or
// search shape, and it is not offered over MCP. Cy reads the owner's own list
// through one module, src/lib/chat/gear-summary.ts, which hands back text and
// never a row; only the chat route may import that module. This file
// holds that with an ALLOW-LIST OF IMPORTERS over every source file under src:
// only the files named in GEAR_OWNER_MODULES may import a gear module or name
// the table, each only as far as its entry says. Whatever is imported, under
// whatever name, an importer that is not listed fails. A later slice that gives
// gear another reader edits the list on purpose, in the change that adds it.

/** The modules that hold gear: its rules, its read, its writes, its one view and Cy's summary of it. */
const GEAR_MODULES = [
  'src/components/me/my-gear.tsx',
  'src/lib/chat/gear-summary.ts',
  'src/lib/gear.ts',
  'src/server/actions/gear.ts',
  'src/server/queries/gear.ts',
]

interface GearReach {
  /** The gear modules the file may import, sorted. */
  readonly imports: readonly string[]
  /** Whether the file may name the table (`userGear`, `user_gear`), a comment included. */
  readonly namesTable: boolean
}

const GEAR_OWNER_MODULES: Readonly<Record<string, GearReach>> = {
  'src/app/(app)/me/page.tsx': {
    imports: ['src/components/me/my-gear.tsx', 'src/server/queries/gear.ts'],
    namesTable: false,
  },
  // The shared chat turn: reads its person's summary and nothing else of gear.
  'src/server/chat-turn-inputs.ts': {
    imports: ['src/lib/chat/gear-summary.ts'],
    namesTable: false,
  },
  'src/components/me/my-gear.tsx': {
    imports: ['src/lib/gear.ts', 'src/server/actions/gear.ts'],
    namesTable: false,
  },
  // The goal builder's page: reads the owner's gear and passes on its keys alone.
  'src/app/(app)/goals/new/page.tsx': {
    imports: ['src/lib/gear.ts', 'src/server/queries/gear.ts'],
    namesTable: false,
  },
  // The Templates page: hands the names down to be offered and compared with each template's needs.
  'src/app/(app)/templates/page.tsx': {
    imports: ['src/server/queries/gear.ts'],
    namesTable: false,
  },
  // Browse templates: hands the names down to be compared with each official template's needs.
  'src/app/(app)/templates/browse/page.tsx': {
    imports: ['src/server/queries/gear.ts'],
    namesTable: false,
  },
  // The calendar page: compares on the server and passes on only what a template is missing.
  'src/app/(app)/calendar/page.tsx': {
    imports: ['src/server/queries/gear.ts'],
    namesTable: false,
  },
  // The Events page: the same, for the editor its rows open.
  'src/app/(app)/events/page.tsx': {
    imports: ['src/server/queries/gear.ts'],
    namesTable: false,
  },
  // Cleans a template's needs and compares them with names it is handed: the pure lib only.
  'src/lib/event-templates.ts': { imports: ['src/lib/gear.ts'], namesTable: false },
  // Matches a habit's needs against gear keys it is handed: the pure lib only.
  'src/lib/goals/compose.ts': { imports: ['src/lib/gear.ts'], namesTable: false },
  // Cy's one reader: the query bound to the turn's person in, a summary string out.
  'src/lib/chat/gear-summary.ts': { imports: ['src/server/queries/gear.ts'], namesTable: false },
  // Defines the table; its CHECKs are built from the lib's constants.
  'src/db/schema.ts': { imports: ['src/lib/gear.ts'], namesTable: true },
  // No data access: a comment names the table its length cap is a CHECK on.
  'src/lib/gear.ts': { imports: [], namesTable: true },
  'src/server/actions/gear.ts': { imports: ['src/lib/gear.ts'], namesTable: true },
  'src/server/queries/gear.ts': { imports: ['src/lib/gear.ts'], namesTable: true },
}

/** Every source file under each of these must be in the scanned set. */
const MUST_BE_SCANNED_WHOLE = [
  'src/app/(app)/chat',
  'src/app/(app)/friends',
  'src/app/(app)/u/[username]',
  'src/app/api/chat',
  'src/components/chat',
  'src/components/friends',
  'src/components/profile',
  'src/components/search',
  'src/lib/chat',
  'src/lib/mcp',
  'src/server/core',
  'src/server/mcp',
]

const GEAR_TABLE_NAMES = /\b(?:userGear|user_gear)\b/i
const TEST_SUFFIX = /\.test(?=\.tsx?$)/

interface GearUse {
  /** The gear modules the file imports in any form, sorted. */
  readonly imports: readonly string[]
  /** `export … from` a gear module: the file would become a gear module nobody lists. */
  readonly reExports: readonly string[]
  /** An export of a name the file imported from a gear module, under any name. */
  readonly passedOn: readonly string[]
  /** Dynamic imports the scan cannot narrow, which could load anything. */
  readonly opaque: readonly string[]
  readonly namesTable: boolean
}

/**
 * The specifier of any import or re-export, erased at compile time or not: a
 * static, side-effect, type-only, `import x = require()` or `export … from`
 * form, an `import('…')` type, or a dynamic `import()` / `require()`.
 */
function anySpecifier(node: ts.Node): string | null {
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
  return dynamicSpecifier(node)
}

/** The gear modules a specifier written in `file` can load (relative `@/` or `./` forms alike). */
function gearModulesOf(file: string, specifier: string): string[] {
  return resolveSpecifier(path.join(ROOT, file), specifier)
    .map((resolved) => path.relative(ROOT, resolved))
    .filter((resolved) => GEAR_MODULES.includes(resolved))
}

/** The local names an import from a gear module binds. */
function boundNames(node: ts.Node): string[] {
  if (ts.isImportEqualsDeclaration(node)) return [node.name.text]
  if (!ts.isImportDeclaration(node) || node.importClause === undefined) return []
  const { name, namedBindings } = node.importClause
  const named =
    namedBindings === undefined
      ? []
      : ts.isNamespaceImport(namedBindings)
        ? [namedBindings.name]
        : namedBindings.elements.map((element) => element.name)
  return [...(name === undefined ? [] : [name]), ...named].map((identifier) => identifier.text)
}

/** Exports that hand on one of `bound` as it is: a list, a default, or an alias. */
function passedOn(statement: ts.Statement, bound: ReadonlySet<string>): string[] {
  const isBound = (node: ts.Node | undefined): boolean =>
    node !== undefined && ts.isIdentifier(node) && bound.has(node.text)
  if (ts.isExportDeclaration(statement)) {
    const { exportClause, moduleSpecifier } = statement
    if (moduleSpecifier !== undefined || exportClause === undefined) return []
    if (!ts.isNamedExports(exportClause)) return []
    return exportClause.elements
      .filter((element) => isBound(element.propertyName ?? element.name))
      .map((element) => element.getText())
  }
  if (ts.isExportAssignment(statement)) {
    return isBound(statement.expression) ? [statement.getText()] : []
  }
  if (!ts.isVariableStatement(statement)) return []
  if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return []
  return statement.declarationList.declarations
    .filter(({ initializer }) => isBound(initializer))
    .map((declaration) => declaration.getText())
}

/** Every name a source exports, whatever it is; `*` for what the scan cannot name. */
function exportedNames(file: string, source: string): string[] {
  return parse(file, source).statements.flatMap((statement) => {
    if (ts.isExportAssignment(statement)) return ['default']
    if (ts.isExportDeclaration(statement)) {
      const { exportClause } = statement
      return exportClause !== undefined && ts.isNamedExports(exportClause)
        ? exportClause.elements.map((element) => element.name.text)
        : ['*']
    }
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return []
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.map((declaration) => declaration.name.getText())
    }
    return [ts.isFunctionDeclaration(statement) ? (statement.name?.text ?? 'default') : '*']
  })
}

/** How a source touches gear. `file` is relative to the repo root and need not exist. */
function gearUse(file: string, source: string): GearUse {
  const imports = new Set<string>()
  const reExports: string[] = []
  const opaque: string[] = []
  const bound = new Set<string>()
  const parsed = parse(file, source)
  for (const node of descendants(parsed)) {
    const specifier = anySpecifier(node)
    if (specifier === null) continue
    if (isOpaque(specifier)) opaque.push(node.getText())
    const reached = gearModulesOf(file, specifier)
    for (const gearModule of reached) imports.add(gearModule)
    if (reached.length > 0) for (const name of boundNames(node)) bound.add(name)
    if (reached.length > 0 && ts.isExportDeclaration(node)) reExports.push(node.getText())
  }
  return {
    imports: [...imports].sort(),
    reExports,
    passedOn: parsed.statements.flatMap((statement) => passedOn(statement, bound)),
    opaque,
    namesTable: GEAR_TABLE_NAMES.test(source),
  }
}

const NOTHING: GearReach = { imports: [], namesTable: false }
const ANYTHING: GearReach = { imports: GEAR_MODULES, namesTable: true }

/** What a file may touch: its own entry; a test, whatever gear its listed subject is tested with. */
function allowedReach(file: string): GearReach {
  if (!TEST_FILE.test(file)) return GEAR_OWNER_MODULES[file] ?? NOTHING
  return file.replace(TEST_SUFFIX, '') in GEAR_OWNER_MODULES ? ANYTHING : NOTHING
}

/** Why a source breaks the owner-only rule; empty when it does not. */
function gearViolations(file: string, source: string): string[] {
  const use = gearUse(file, source)
  const allowed = allowedReach(file)
  return [
    ...use.imports
      .filter((gearModule) => !allowed.imports.includes(gearModule))
      .map((gearModule) => `${file} imports ${gearModule}`),
    ...(use.namesTable && !allowed.namesTable ? [`${file} names the gear table`] : []),
    ...use.reExports.map((text) => `${file} re-exports a gear module: ${text}`),
    ...use.passedOn.map((text) => `${file} exports what it imported from gear: ${text}`),
    ...use.opaque.map((text) => `${file} has a dynamic import the scan cannot read: ${text}`),
  ]
}

function isPlainInput(parameter: ts.ParameterDeclaration): boolean {
  return (
    ts.isIdentifier(parameter.name) &&
    parameter.name.text === 'input' &&
    parameter.type?.kind === ts.SyntaxKind.UnknownKeyword &&
    parameter.dotDotDotToken === undefined &&
    parameter.questionToken === undefined &&
    parameter.initializer === undefined
  )
}

/**
 * The two functions that take a user id, and nothing else, so a turn of Cy can
 * run for a caller with no session. "the gear of a turn's person" below holds
 * who may reach them: the one chain from the shared chat turn.
 */
const TURN_READS: ReadonlySet<string> = new Set([
  'getGearSummary(userId: string)',
  'getMyGearFor(userId: string)',
])

/** Every other gear function takes nothing, or one `input: unknown` that a strict schema parses. */
function parameterViolations(name: string, fn: FunctionNode): string[] {
  const parameters = fn.parameters
  if (parameters.length === 0) return []
  if (parameters.length === 1 && parameters.every(isPlainInput)) return []
  const shape = parameters.map((parameter) => parameter.getText()).join(', ')
  if (TURN_READS.has(`${name}(${shape})`)) return []
  return [`${name} takes (${shape})`]
}

/** Why one top-level statement exports something other than such a function. */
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
    return parameterViolations(statement.name?.text ?? 'default', statement)
  }
  if (!ts.isVariableStatement(statement)) {
    return [`an export that is not a function: ${statement.getText()}`]
  }
  return statement.declarationList.declarations.flatMap((declaration) => {
    const name = declaration.name.getText()
    const value = declaration.initializer
    if (value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
      return parameterViolations(name, value)
    }
    // An alias or a wrapper call would export a function whose parameters this scan never sees.
    return [`${name} is not an inline function`]
  })
}

/**
 * Why a gear server module could be handed someone's id; empty when it cannot.
 * No parameter name is trusted to mean "not a user id", so the only shapes
 * allowed are `()` and `(input: unknown)`, and those of `TURN_READS`.
 */
function signatureViolations(file: string, source: string): string[] {
  return parse(file, source).statements.flatMap(exportViolations)
}

/** An identifier that names the gear table's export, in any case. */
const TABLE_IDENTIFIER = /^user_?gear$/i

/**
 * Every use of the table's name in the schema other than its own declaration:
 * an alias, a relation, an export under another name. Names inside string
 * literals (the table and its constraints) are not identifiers and pass.
 */
function schemaTableReferences(file: string, source: string): string[] {
  return descendants(parse(file, source))
    .filter(ts.isIdentifier)
    .filter((identifier) => TABLE_IDENTIFIER.test(identifier.text))
    .filter(
      (identifier) =>
        !(ts.isVariableDeclaration(identifier.parent) && identifier.parent.name === identifier),
    )
    .map((identifier) => identifier.parent.getText())
}

/** The names a gear server module exports as functions: declarations, arrows and function expressions. */
function exportedFunctionNames(file: string, source: string): string[] {
  return parse(file, source)
    .statements.filter((statement) => hasModifier(statement, ts.SyntaxKind.ExportKeyword))
    .flatMap((statement) => {
      if (ts.isFunctionDeclaration(statement)) return [statement.name?.text ?? 'default']
      if (!ts.isVariableStatement(statement)) return []
      return statement.declarationList.declarations
        .filter(
          (declaration) =>
            declaration.initializer !== undefined &&
            (ts.isArrowFunction(declaration.initializer) ||
              ts.isFunctionExpression(declaration.initializer)),
        )
        .map((declaration) => declaration.name.getText())
    })
}

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')

/** Every TypeScript source under src, tests included, relative to the repo root. */
const scanned = readdirSync(SRC, { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
  .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
  .sort()

/** The whole-tree scan parses every source file; a loaded CI runner needs more than the default 5 s. */
const WHOLE_TREE_SCAN_TIMEOUT_MS = 60_000

const GEAR_SERVER_MODULES = [
  'src/lib/chat/gear-summary.ts',
  'src/server/actions/gear.ts',
  'src/server/queries/gear.ts',
]
const CHAT_FIXTURE = 'src/lib/chat/fixture.ts'
const MCP_FIXTURE = 'src/server/mcp/fixture.ts'
const ACTION_FIXTURE = 'src/server/actions/fixture.ts'

describe('gear privacy: the scan', () => {
  it.each(MUST_BE_SCANNED)('reads %s', (file) => {
    expect(scanned).toContain(file)
  })

  it.each(MUST_BE_SCANNED_WHOLE)('reads every source file under %s', (directory) => {
    const listed = readdirSync(path.join(ROOT, directory), { recursive: true })
      .map((name) => path.join(directory, String(name)))
      .filter((file) => SOURCE_FILE.test(file))
    expect(listed.length).toBeGreaterThan(0)
    expect(scanned).toEqual(expect.arrayContaining(listed))
  })

  it('reads every listed owner module and gear module', () => {
    expect(scanned).toEqual(expect.arrayContaining(Object.keys(GEAR_OWNER_MODULES)))
    expect(scanned).toEqual(expect.arrayContaining(GEAR_MODULES))
  })

  it(
    'no file under src touches gear beyond the allow-list',
    () => {
      expect(scanned.flatMap((file) => gearViolations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each(Object.entries(GEAR_OWNER_MODULES))(
    '%s touches exactly what its entry says, so no entry allows more than is used',
    (file, reach) => {
      const use = gearUse(file, read(file))
      expect({ imports: use.imports, namesTable: use.namesTable }).toEqual(reach)
    },
  )
})

describe('gear privacy: an importer that is not listed is refused', () => {
  it.each([
    ['the read by name', CHAT_FIXTURE, "import { getMyGear } from '@/server/queries/gear'"],
    ['a renamed import', CHAT_FIXTURE, "import { getMyGear as mine } from '@/server/queries/gear'"],
    ['an export added later', MCP_FIXTURE, "import { gearOf } from '@/server/queries/gear'"],
    ['a namespace import', MCP_FIXTURE, "import * as gear from '@/server/queries/gear'"],
    ['a default import', MCP_FIXTURE, "import gear from '@/server/actions/gear'"],
    ['a side-effect import', MCP_FIXTURE, "import '@/server/actions/gear'"],
    ['a type-only import', CHAT_FIXTURE, "import type { GearItem } from '@/lib/gear'"],
    ['an import type', CHAT_FIXTURE, "type Item = import('@/lib/gear').GearItem"],
    ['the lib', MCP_FIXTURE, "import { gearKey } from '@/lib/gear'"],
    ['the view', 'src/components/profile/fixture.tsx', "import { MyGear } from '../me/my-gear'"],
    ['a relative import', CHAT_FIXTURE, "import { getMyGear } from '../../server/queries/gear'"],
    ['a sibling import', ACTION_FIXTURE, "import { addGear } from './gear'"],
    ['a .js specifier', ACTION_FIXTURE, "import { addGear } from './gear.js'"],
    ['a .ts specifier', CHAT_FIXTURE, "import { getMyGear } from '@/server/queries/gear.ts'"],
    ['a dynamic import', MCP_FIXTURE, "const gear = await import('@/server/queries/gear')"],
    ['a require', MCP_FIXTURE, "const gear = require('@/server/queries/gear')"],
    ['a template import', MCP_FIXTURE, 'const m = await import(`@/server/queries/${name}`)'],
    ['an import the scan cannot read', MCP_FIXTURE, 'const m = await import(name)'],
    ['a re-export', 'src/server/barrel.ts', "export { getMyGear } from '@/server/queries/gear'"],
    ['an export-star', 'src/server/barrel.ts', "export * from './queries/gear'"],
    ['a type re-export', 'src/lib/barrel.ts', "export type { GearItem } from './gear'"],
    ['the table', 'src/server/queries/profile.ts', 'const rows = db.select().from(userGear)'],
    ['the table through the schema', CHAT_FIXTURE, 'const table = schema.userGear'],
    ['the table in raw SQL', MCP_FIXTURE, 'const q = sql`select name from user_gear`'],
    ['the table in upper case', MCP_FIXTURE, 'const q = sql`select name from USER_GEAR`'],
    ['the table under another case', CHAT_FIXTURE, 'const table = schema.USERGEAR'],
    ['a test of an unlisted file', 'src/lib/chat/tools.test.ts', "import '@/server/queries/gear'"],
    // The /me skeleton draws My gear without reading it (#758): it is not listed.
    ['the /me skeleton', 'src/app/(app)/me/loading.tsx', "import '@/lib/gear'"],
  ])('%s', (_name, file, source) => {
    expect(gearViolations(file, source)).not.toEqual([])
  })

  it.each([
    ['a listed file reaching past its entry', "import { getMyGear } from '@/server/queries/gear'"],
    ['a listed file naming the table', "import { userGear } from '@/db/schema'"],
    ['a listed file re-exporting what it may import', "export { GEAR_GROUPS } from '@/lib/gear'"],
  ])('%s', (_name, source) => {
    expect(gearViolations('src/components/me/my-gear.tsx', source)).not.toEqual([])
  })

  // Cy's summary module hands gear on, so its own importers are limited too.
  it.each([
    ['a second chat file', CHAT_FIXTURE],
    ['the chat tools', 'src/lib/chat/tools.ts'],
    ['the context builder', 'src/lib/chat/context-builder.ts'],
    ['another file beside the chat route', 'src/app/api/chat/fixture.ts'],
    ['the chat route itself', 'src/app/api/chat/route.ts'],
    ['another module of the chat turn', 'src/server/chat-turn-run.ts'],
    ['an MCP file', MCP_FIXTURE],
    ['a core file', 'src/server/core/fixture.ts'],
    ['a friends file', 'src/components/friends/fixture.tsx'],
    ['a profile file', 'src/components/profile/fixture.tsx'],
    ['a search file', 'src/components/search/fixture.tsx'],
    ['the owner page, which has its own read', 'src/app/(app)/me/page.tsx'],
  ])("Cy's summary, imported by %s", (_label, file) => {
    const source = "import { getGearSummary } from '@/lib/chat/gear-summary'"
    expect(gearViolations(file, source).join()).toContain('src/lib/chat/gear-summary.ts')
  })

  it.each([
    ['the query itself', 'src/server/chat-turn-inputs.ts', '@/server/queries/gear'],
    ['the actions', 'src/lib/chat/gear-summary.ts', '@/server/actions/gear'],
  ])('%s, past the reach of a listed chat file', (_label, file, specifier) => {
    expect(gearViolations(file, `import { x } from '${specifier}'`)).not.toEqual([])
  })

  // A listed importer that exports what it imported would be an unlisted gear module.
  describe('a listed importer that hands gear on', () => {
    const ROUTE = 'src/server/chat-turn-inputs.ts'
    const IMPORT = "import { getGearSummary } from '@/lib/chat/gear-summary'"
    it.each([
      ['an export list', `${IMPORT}; export { getGearSummary }`],
      ['a renamed export', `${IMPORT}; export { getGearSummary as summary }`],
      ['a default export', `${IMPORT}; export default getGearSummary`],
      ['an alias', `${IMPORT}; export const x = getGearSummary`],
      [
        'a renamed import',
        "import { getGearSummary as mine } from '@/lib/chat/gear-summary'; export { mine }",
      ],
      ['a namespace', "import * as gear from '@/lib/chat/gear-summary'; export { gear }"],
    ])('%s is refused', (_label, source) => {
      expect(gearViolations(ROUTE, source).join()).toContain('exports what it imported from gear')
    })

    it('an export of its own, and a use of the import, are not', () => {
      expect(
        gearViolations(ROUTE, `${IMPORT}; export const max = 1; const read = getGearSummary`),
      ).toEqual([])
    })

    // A wrapper is no alias, so the importer's exports are pinned by name as well.
    it('the inputs of a turn export their one reader and two shapes, nothing else', () => {
      expect(exportedNames(ROUTE, read(ROUTE))).toEqual(['*', '*', 'readTurnInputs'])
      // The two that are no function are shapes, gone at run time.
      expect(read(ROUTE).match(/^export interface /gm)).toHaveLength(2)
    })

    it.each([
      ['a wrapper', 'export const gear = () => getGearSummary()', 'gear'],
      ['a function', 'export async function gear() { return getGearSummary() }', 'gear'],
      ['a default function', 'export default function () { return getGearSummary() }', 'default'],
      ['an export list', 'const gear = 1; export { gear }', 'gear'],
      ['a star', "export * from './gear'", '*'],
      ['a class', 'export class Gear {}', '*'],
    ])('the pin sees %s', (_label, source, name) => {
      expect(exportedNames(ROUTE, source)).toEqual([name])
    })
  })

  it('names the importer and the module it reached', () => {
    expect(
      gearViolations(CHAT_FIXTURE, "import { anything } from '@/server/queries/gear'"),
    ).toEqual(['src/lib/chat/fixture.ts imports src/server/queries/gear.ts'])
  })

  it.each([
    ['a module whose name only starts the same', CHAT_FIXTURE, "import { x } from '@/lib/gearbox'"],
    [
      'a specifier in a comment',
      MCP_FIXTURE,
      "// import { getMyGear } from '@/server/queries/gear'",
    ],
    ['a specifier in a string', MCP_FIXTURE, "const note = '@/server/queries/gear'"],
    [
      'another import',
      CHAT_FIXTURE,
      "import { z } from 'zod'\nconst m = await import('@/lib/logger')",
    ],
    ['what a listed file is listed for', 'src/components/me/my-gear.tsx', "import '@/lib/gear'"],
    [
      'a test of a listed file',
      'src/components/me/my-gear.test.tsx',
      "import { getMyGear } from '@/server/queries/gear'\nconst table = userGear",
    ],
  ])('allows %s', (_name, file, source) => {
    expect(gearViolations(file, source)).toEqual([])
  })
})

describe('gear privacy: the schema names the table only where it declares it', () => {
  it('holds for src/db/schema.ts', () => {
    expect(schemaTableReferences('src/db/schema.ts', read('src/db/schema.ts'))).toEqual([])
  })

  it.each([
    ['an alias', 'export const userGear = pgTable("user_gear", {})\nconst mine = userGear'],
    [
      'a relation',
      'export const userGear = pgTable("user_gear", {})\nrelations(userGear, () => ({}))',
    ],
    [
      'an export under another name',
      'const userGear = pgTable("t", {})\nexport { userGear as mine }',
    ],
    ['a reference in another case', 'const a = pgTable("t", {})\nexport const b = USERGEAR.id'],
    ['a property access', 'export const userGear = pgTable("t", {})\nconst x = schema.userGear'],
  ])('refuses %s', (_name, source) => {
    expect(schemaTableReferences('src/db/schema.ts', source)).not.toEqual([])
  })

  it('allows the declaration alone, and a constraint named after the table', () => {
    expect(
      schemaTableReferences(
        'src/db/schema.ts',
        "export const userGear = pgTable('user_gear', {}, () => [index('user_gear_series_id_idx')])",
      ),
    ).toEqual([])
  })
})

describe('gear privacy: a page that needs names reads names', () => {
  it.each(['goals/new', 'templates', 'templates/browse', 'calendar', 'events'])(
    '/%s imports the names read alone',
    (route) => {
      const source = read(`src/app/(app)/${route}/page.tsx`)
      // Without the `@/`, so a relative path to the same module is read too.
      const imports = source.split('\n').filter((line) => line.includes('server/queries/gear'))
      expect(imports).toEqual(["import { getMyGearNames } from '@/server/queries/gear'"])
    },
  )
})

describe("gear privacy: the gear of a turn's person", () => {
  const filesWith = (word: string): string[] =>
    scanned.filter((file) => !/\.test\.tsx?$/.test(file) && read(file).includes(word))

  it.each([
    ['getMyGearFor', ['src/lib/chat/gear-summary.ts', 'src/server/queries/gear.ts']],
    ['readTurnInputs', ['src/server/chat-turn-inputs.ts', 'src/server/chat-turn.ts']],
    // A route that runs a turn for the person it authenticated is added here on purpose.
    [
      'runChatTurn',
      [
        'src/app/api/chat/route.ts',
        // The phone app's turn routes: the person its access token names (`serveWrite`).
        'src/server/api-v1/chat-turns.ts',
        'src/server/chat-turn.ts',
      ],
    ],
  ])('%s is named only by its module and its known callers', (word, files) => {
    expect(filesWith(word)).toEqual(files)
  })
})

describe('gear privacy: no gear server module takes a user id outside a turn', () => {
  it('each exports exactly its known functions, in the shapes they may have', () => {
    const exported = GEAR_SERVER_MODULES.map((file) => exportedFunctionNames(file, read(file)))
    expect(exported).toEqual([
      ['getGearSummary'],
      ['addGear', 'removeGear'],
      ['getMyGear', 'getMyGearFor', 'getMyGearNames'],
    ])
    expect(GEAR_SERVER_MODULES.flatMap((file) => signatureViolations(file, read(file)))).toEqual([])
  })

  it('names every exported function, arrow and function expression included', () => {
    expect(
      exportedFunctionNames(
        'src/server/queries/gear.ts',
        [
          'export async function a() {}',
          'export const b = async (input: unknown) => {}',
          'export const c = async function (input: unknown) {}',
          'export const d = 1',
          'async function e() {}',
          'export interface F {}',
        ].join('\n'),
      ),
    ).toEqual(['a', 'b', 'c'])
  })

  it.each([
    ['a userId', 'export async function gearOf(userId: string) {}'],
    ['an id under another name', 'export async function gearOf(ownerId: string) {}'],
    ['a bare id', 'export async function gearOf(id: string) {}'],
    ['a turn read under another name', 'export async function gearFor(userId: string) {}'],
    ['a turn read with more', 'export async function getMyGearFor(userId: string, x: string) {}'],
    ['a second parameter', 'export async function addGear(input: unknown, who: string) {}'],
    ['a typed input', 'export async function addGear(input: { userId: string }) {}'],
    ['an input of another type', 'export async function addGear(input: string) {}'],
    ['an untyped input', 'export async function addGear(input) {}'],
    ['an optional input', 'export async function addGear(input?: unknown) {}'],
    ['a defaulted input', 'export async function addGear(input: unknown = SOMEONE) {}'],
    ['an unknown under another name', 'export async function gearOf(userId: unknown) {}'],
    ['a destructured parameter', 'export async function gearOf({ userId }: Who) {}'],
    ['a rest parameter', 'export async function gearOf(...input: unknown[]) {}'],
    ['an arrow export', 'export const gearOf = async (who: string) => {}'],
    ['a function expression', 'export const gearOf = async function (who: string) {}'],
    [
      'a multi-line signature',
      'export async function gearOf(\n  input: unknown,\n  who: string,\n) {}',
    ],
    ['a multi-line arrow', 'export const gearOf = async (\n  who: string,\n) => {}'],
    ['a function that is not async', 'export function gearOf(who: string) {}'],
    ['a default export', 'export default async function (who: string) {}'],
    ['an overload', 'export function f(who: string): void\nexport function f(input: unknown) {}'],
    ['an alias export', 'export const gearOf = readGearOf'],
    ['a wrapped export', 'export const gearOf = wrap(async (who: string) => {})'],
    ['an export list', 'async function gearOf(who: string) {}\nexport { gearOf }'],
    ['a re-export', "export { gearOf } from './elsewhere'"],
    ['a default export of an expression', 'export default readGearOf'],
    ['an exported class', 'export class GearReader {}'],
  ])('refuses %s', (_name, source) => {
    expect(signatureViolations('src/server/queries/gear.ts', source)).not.toEqual([])
  })

  it.each([
    ['no parameter', 'export async function getMyGear(): Promise<void> {}'],
    ['one unknown input', 'export async function addGear(input: unknown): Promise<void> {}'],
    ['an arrow with one unknown input', 'export const addGear = async (input: unknown) => {}'],
    ['a multi-line unknown input', 'export async function addGear(\n  input: unknown,\n) {}'],
    ['a function that is not exported', 'async function gearCount(userId: string) {}'],
    ['exported types', 'export interface Row {}\nexport type Id = string\nexport type { Other }'],
  ])('allows %s', (_name, source) => {
    expect(signatureViolations('src/server/actions/gear.ts', source)).toEqual([])
  })
})
