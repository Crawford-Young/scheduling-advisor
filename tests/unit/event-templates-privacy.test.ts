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

// My templates are OWNER-ONLY (docs/agents/event-templates.md): a template is
// never in a friend, profile or search shape, Cy reads only the chat user's own
// (through cy-templates.ts, from the chat tools), and it is not offered over
// MCP. Modelled on gear-privacy.test.ts: an ALLOW-LIST OF IMPORTERS over every
// source file under src. Only the files named in
// TEMPLATE_OWNER_MODULES may import a template module or name the table, each
// only as far as its entry says. A later slice that gives templates another
// reader (the store, Cy reading and applying them in cybond-specs#45) edits the
// list on purpose, in the change that adds it.

/** The modules that hold templates: the rules, the read, Cy's read, the writes, the five views and Cybond's own templates. */
const TEMPLATE_MODULES = [
  'src/components/forms/save-as-template.tsx',
  'src/components/templates/official-template-browser.tsx',
  'src/components/templates/template-form-dialog.tsx',
  'src/components/templates/template-list.tsx',
  'src/components/templates/template-needs-field.tsx',
  'src/lib/event-templates.ts',
  'src/lib/official-templates.ts',
  'src/server/actions/event-templates.ts',
  'src/server/queries/cy-templates.ts',
  'src/server/queries/event-templates.ts',
]

interface TemplateReach {
  /** The template modules the file may import, sorted. */
  readonly imports: readonly string[]
  /** Whether the file may name the table (`eventTemplates`, `event_templates`), a comment included. */
  readonly namesTable: boolean
}

const LIB = 'src/lib/event-templates.ts'
const ACTIONS = 'src/server/actions/event-templates.ts'
const QUERIES = 'src/server/queries/event-templates.ts'
const SAVE_AS_TEMPLATE = 'src/components/forms/save-as-template.tsx'
const TEMPLATE_DIALOG = 'src/components/templates/template-form-dialog.tsx'
const TEMPLATE_LIST = 'src/components/templates/template-list.tsx'
const NEEDS_FIELD = 'src/components/templates/template-needs-field.tsx'
const OFFICIAL_LIB = 'src/lib/official-templates.ts'
const OFFICIAL_BROWSER = 'src/components/templates/official-template-browser.tsx'
const CY_TEMPLATES = 'src/server/queries/cy-templates.ts'

const TEMPLATE_OWNER_MODULES: Readonly<Record<string, TemplateReach>> = {
  // Reads the owner's list, shapes it for the menu and hands the save action down as a prop;
  // checks `?template=` against the official templates' keys.
  'src/app/(app)/calendar/page.tsx': {
    imports: [LIB, OFFICIAL_LIB, ACTIONS, QUERIES].sort(),
    namesTable: false,
  },
  // The same for the Events page, whose editor is the calendar's (#799).
  'src/app/(app)/events/page.tsx': {
    imports: [LIB, ACTIONS, QUERIES].sort(),
    namesTable: false,
  },
  // The Templates page (#828): reads the owner's list and hands the four actions down as props.
  // Settings is not listed: it only links here, so a template read there is refused.
  'src/app/(app)/templates/page.tsx': {
    imports: [TEMPLATE_LIST, ACTIONS, QUERIES].sort(),
    namesTable: false,
  },
  // Browse templates: hands the create action down as a prop. It reads no template of anyone's.
  'src/app/(app)/templates/browse/page.tsx': {
    imports: [OFFICIAL_BROWSER, ACTIONS].sort(),
    namesTable: false,
  },
  // Types only from the lib: the list and the injected save pass through to the dialogs. An
  // official template fills the new-event form (`?template=`).
  'src/components/calendar/calendar-client.tsx': {
    imports: [LIB, OFFICIAL_LIB].sort(),
    namesTable: false,
  },
  'src/components/events/event-templates-context.tsx': { imports: [LIB], namesTable: false },
  'src/components/forms/details-editor.tsx': { imports: [LIB], namesTable: false },
  'src/components/forms/event-form-dialog.tsx': {
    imports: [SAVE_AS_TEMPLATE, LIB].sort(),
    namesTable: false,
  },
  // The dialog's template tests: a test with no same-named subject, so listed itself.
  'src/components/forms/event-form-templates.test.tsx': { imports: [LIB], namesTable: false },
  [SAVE_AS_TEMPLATE]: { imports: [LIB], namesTable: false },
  // Client views: the rules and types only; the actions arrive as props, never imported.
  [TEMPLATE_DIALOG]: { imports: [NEEDS_FIELD, LIB].sort(), namesTable: false },
  [NEEDS_FIELD]: { imports: [LIB], namesTable: false },
  [TEMPLATE_LIST]: { imports: [TEMPLATE_DIALOG, LIB].sort(), namesTable: false },
  // Cybond's own templates to browse; its save arrives as a prop, never imported.
  [OFFICIAL_BROWSER]: { imports: [LIB, OFFICIAL_LIB].sort(), namesTable: false },
  // Constants alone: the whole-day length from the lib, no data access.
  [OFFICIAL_LIB]: { imports: [LIB], namesTable: false },
  // Defines the table; its CHECKs are built from the lib's constants.
  'src/db/schema.ts': { imports: [LIB], namesTable: true },
  // No data access: comments name the table its caps are CHECKs on.
  [LIB]: { imports: [], namesTable: true },
  [ACTIONS]: { imports: [LIB], namesTable: true },
  [QUERIES]: { imports: [LIB], namesTable: true },
  // Cy's one read (cybond-specs#45): the session-bound list as summary lines, and
  // one of the caller's own templates as fresh blocks for a proposal. Takes no user id.
  [CY_TEMPLATES]: { imports: [LIB, QUERIES].sort(), namesTable: false },
  // The chat tools: getTemplates and proposeEvent's templateId reach templates only through it.
  'src/lib/chat/tools.ts': { imports: [CY_TEMPLATES], namesTable: false },
}

/** Every source file under each of these must be in the scanned set. */
const MUST_BE_SCANNED_WHOLE = [
  'src/app/(app)/chat',
  'src/app/(app)/events',
  'src/app/(app)/friends',
  'src/app/(app)/u/[username]',
  'src/app/api/chat',
  'src/components/chat',
  'src/components/first-run',
  'src/components/friends',
  'src/components/profile',
  'src/components/search',
  'src/lib/chat',
  'src/lib/mcp',
  'src/server/core',
  'src/server/mcp',
]

const TEMPLATE_TABLE_NAMES = /\b(?:eventTemplates|event_templates)\b/
const TEST_SUFFIX = /\.test(?=\.tsx?$)/

interface TemplateUse {
  readonly imports: readonly string[]
  /** `export … from` a template module: the file would become a template module nobody lists. */
  readonly reExports: readonly string[]
  /** Dynamic imports the scan cannot narrow, which could load anything. */
  readonly opaque: readonly string[]
  readonly namesTable: boolean
}

/** The specifier of any import or re-export, erased at compile time or not. */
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

function templateModulesOf(file: string, specifier: string): string[] {
  return resolveSpecifier(path.join(ROOT, file), specifier)
    .map((resolved) => path.relative(ROOT, resolved))
    .filter((resolved) => TEMPLATE_MODULES.includes(resolved))
}

/** How a source touches templates. `file` is relative to the repo root and need not exist. */
function templateUse(file: string, source: string): TemplateUse {
  const imports = new Set<string>()
  const reExports: string[] = []
  const opaque: string[] = []
  for (const node of descendants(parse(file, source))) {
    const specifier = anySpecifier(node)
    if (specifier === null) continue
    if (isOpaque(specifier)) opaque.push(node.getText())
    const reached = templateModulesOf(file, specifier)
    for (const templateModule of reached) imports.add(templateModule)
    if (reached.length > 0 && ts.isExportDeclaration(node)) reExports.push(node.getText())
  }
  return {
    imports: [...imports].sort(),
    reExports,
    opaque,
    namesTable: TEMPLATE_TABLE_NAMES.test(source),
  }
}

const NOTHING: TemplateReach = { imports: [], namesTable: false }
const ANYTHING: TemplateReach = { imports: TEMPLATE_MODULES, namesTable: true }

/** A listed file: its own entry. A test: whatever its listed subject is tested with. */
function allowedReach(file: string): TemplateReach {
  const entry = TEMPLATE_OWNER_MODULES[file]
  if (entry !== undefined || !TEST_FILE.test(file)) return entry ?? NOTHING
  return file.replace(TEST_SUFFIX, '') in TEMPLATE_OWNER_MODULES ? ANYTHING : NOTHING
}

/** Why a source breaks the owner-only rule; empty when it does not. */
function templateViolations(file: string, source: string): string[] {
  const use = templateUse(file, source)
  const allowed = allowedReach(file)
  return [
    ...use.imports
      .filter((templateModule) => !allowed.imports.includes(templateModule))
      .map((templateModule) => `${file} imports ${templateModule}`),
    ...(use.namesTable && !allowed.namesTable ? [`${file} names the templates table`] : []),
    ...use.reExports.map((text) => `${file} re-exports a template module: ${text}`),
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
 * The three functions that take a user id, so a turn of Cy can run for a caller
 * with no session. The read behind them is named by Cy's read alone (below),
 * which only the chat tools import.
 */
const TURN_READS: ReadonlySet<string> = new Set([
  'getMyTemplatesFor(userId: string)',
  'getCyTemplates(userId: string)',
  'applyCyTemplate(userId: string, input: unknown)',
])

/** Every other template server function takes nothing, or one `input: unknown` a strict schema parses. */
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
    return [`${name} is not an inline function`]
  })
}

function signatureViolations(file: string, source: string): string[] {
  return parse(file, source).statements.flatMap(exportViolations)
}

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8')

/** Every TypeScript source under src, tests included, relative to the repo root. */
const scanned = readdirSync(SRC, { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
  .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)))
  .sort()

/** The whole-tree scan parses every source file; a loaded CI runner needs more than 5 s. */
const WHOLE_TREE_SCAN_TIMEOUT_MS = 60_000

const SERVER_MODULES = [ACTIONS, QUERIES, CY_TEMPLATES]
const CHAT_FIXTURE = 'src/lib/chat/fixture.ts'
const MCP_FIXTURE = 'src/server/mcp/fixture.ts'
const LISTED = 'src/components/forms/details-editor.tsx'

describe('event templates privacy: the scan', () => {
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

  it('reads every listed owner module and template module', () => {
    expect(scanned).toEqual(expect.arrayContaining(Object.keys(TEMPLATE_OWNER_MODULES)))
    expect(scanned).toEqual(expect.arrayContaining(TEMPLATE_MODULES))
  })

  it(
    'no file under src touches templates beyond the allow-list',
    () => {
      expect(scanned.flatMap((file) => templateViolations(file, read(file)))).toEqual([])
    },
    WHOLE_TREE_SCAN_TIMEOUT_MS,
  )

  it.each(Object.entries(TEMPLATE_OWNER_MODULES))(
    '%s touches exactly what its entry says, so no entry allows more than is used',
    (file, reach) => {
      const use = templateUse(file, read(file))
      expect({ imports: use.imports, namesTable: use.namesTable }).toEqual(reach)
    },
  )
})

describe('event templates privacy: an importer that is not listed is refused', () => {
  it.each([
    ['the read', CHAT_FIXTURE, "import { getMyTemplates } from '@/server/queries/event-templates'"],
    [
      'a renamed import',
      MCP_FIXTURE,
      "import { getMyTemplates as t } from '@/server/queries/event-templates'",
    ],
    ['a namespace import', MCP_FIXTURE, "import * as t from '@/server/actions/event-templates'"],
    ['a side-effect import', MCP_FIXTURE, "import '@/server/actions/event-templates'"],
    [
      'a type-only import',
      CHAT_FIXTURE,
      "import type { EventTemplate } from '@/lib/event-templates'",
    ],
    ['an import type', CHAT_FIXTURE, "type T = import('@/lib/event-templates').EventTemplate"],
    [
      'the first run',
      'src/components/first-run/fixture.tsx',
      "import { LIB } from '@/lib/event-templates'",
    ],
    [
      'the Events page',
      'src/app/(app)/events/fixture.tsx',
      "import '@/server/queries/event-templates'",
    ],
    [
      'the Templates list',
      'src/components/profile/fixture.tsx',
      "import { TemplateList } from '@/components/templates/template-list'",
    ],
    [
      'the official templates in chat',
      CHAT_FIXTURE,
      "import { OFFICIAL_TEMPLATES } from '@/lib/official-templates'",
    ],
    [
      'the official templates over MCP',
      MCP_FIXTURE,
      "import { officialTemplate } from '@/lib/official-templates'",
    ],
    [
      'the official templates in search',
      'src/components/search/fixture.tsx',
      "import '@/lib/official-templates'",
    ],
    [
      'the official template browser',
      'src/components/profile/fixture.tsx',
      "import { OfficialTemplateBrowser } from '@/components/templates/official-template-browser'",
    ],
    [
      'the template dialog',
      'src/components/friends/fixture.tsx',
      "import { TemplateFormDialog } from '../templates/template-form-dialog'",
    ],
    [
      'Settings reading templates again',
      'src/app/(app)/settings/page.tsx',
      "import { getMyTemplates } from '@/server/queries/event-templates'",
    ],
    [
      'the dialog control',
      'src/components/chat/fixture.tsx',
      "import { SaveAsTemplate } from '../forms/save-as-template'",
    ],
    [
      'a relative import',
      CHAT_FIXTURE,
      "import { getMyTemplates } from '../../server/queries/event-templates'",
    ],
    [
      'a .js specifier',
      'src/server/actions/fixture.ts',
      "import { deleteTemplate } from './event-templates.js'",
    ],
    ['a dynamic import', MCP_FIXTURE, "const t = await import('@/server/queries/event-templates')"],
    ['a require', MCP_FIXTURE, "const t = require('@/server/queries/event-templates')"],
    ['an import the scan cannot read', MCP_FIXTURE, 'const m = await import(name)'],
    [
      'a re-export',
      'src/server/barrel.ts',
      "export { getMyTemplates } from './queries/event-templates'",
    ],
    [
      "Cy's read outside the chat tools",
      'src/lib/chat/context-builder.ts',
      "import { getCyTemplates } from '@/server/queries/cy-templates'",
    ],
    [
      "Cy's read over MCP",
      MCP_FIXTURE,
      "import { applyCyTemplate } from '@/server/queries/cy-templates'",
    ],
    ['the table', 'src/server/queries/profile.ts', 'const rows = db.select().from(eventTemplates)'],
    ['the table in raw SQL', MCP_FIXTURE, 'const q = sql`select name from event_templates`'],
    [
      'a test of an unlisted file',
      'src/lib/chat/context-builder.test.ts',
      "import '@/lib/event-templates'",
    ],
  ])('%s', (_name, file, source) => {
    expect(templateViolations(file, source)).not.toEqual([])
  })

  it.each([
    [
      'a listed file reaching past its entry',
      "import { getMyTemplates } from '@/server/queries/event-templates'",
    ],
    ['a listed file naming the table', "import { eventTemplates } from '@/db/schema'"],
    [
      'a listed file re-exporting what it may import',
      "export { MAX_TEMPLATES } from '@/lib/event-templates'",
    ],
  ])('%s', (_name, source) => {
    expect(templateViolations(LISTED, source)).not.toEqual([])
  })

  it('names the importer and the module it reached', () => {
    expect(
      templateViolations(CHAT_FIXTURE, "import { x } from '@/server/queries/event-templates'"),
    ).toEqual(['src/lib/chat/fixture.ts imports src/server/queries/event-templates.ts'])
  })

  it.each([
    [
      'a module whose name only starts the same',
      CHAT_FIXTURE,
      "import { x } from '@/lib/event-templates-extra'",
    ],
    [
      'the built-in detail templates',
      CHAT_FIXTURE,
      "import { DETAIL_TEMPLATES } from '@/lib/detail-templates'",
    ],
    [
      'a specifier in a comment',
      MCP_FIXTURE,
      "// import { getMyTemplates } from '@/server/queries/event-templates'",
    ],
    [
      'what a listed file is listed for',
      LISTED,
      "import type { EventTemplate } from '@/lib/event-templates'",
    ],
    [
      'a test of a listed file',
      'src/components/forms/details-editor.test.tsx',
      "import '@/server/queries/event-templates'\nconst t = eventTemplates",
    ],
  ])('allows %s', (_name, file, source) => {
    expect(templateViolations(file, source)).toEqual([])
  })
})

describe('event templates privacy: no template server module takes a user id outside a turn', () => {
  it("the read by user id is named only by its module and Cy's read", () => {
    const named = scanned.filter(
      (file) => !/\.test\.tsx?$/.test(file) && read(file).includes('getMyTemplatesFor'),
    )
    expect(named).toEqual([CY_TEMPLATES, 'src/server/queries/event-templates.ts'])
  })

  it('each exports exactly its known functions, in the shapes they may have', () => {
    const exported = SERVER_MODULES.map((file) =>
      parse(file, read(file))
        .statements.filter((statement) => hasModifier(statement, ts.SyntaxKind.ExportKeyword))
        .filter(ts.isFunctionDeclaration)
        .map((statement) => statement.name?.text),
    )
    expect(exported).toEqual([
      ['saveEventAsTemplate', 'renameTemplate', 'deleteTemplate', 'createTemplate', 'editTemplate'],
      ['getMyTemplates', 'getMyTemplatesFor'],
      ['getCyTemplates', 'applyCyTemplate'],
    ])
    expect(SERVER_MODULES.flatMap((file) => signatureViolations(file, read(file)))).toEqual([])
  })

  it.each([
    ['a userId', 'export async function templatesOf(userId: string) {}'],
    ['an id under another name', 'export async function templatesOf(ownerId: string) {}'],
    ['a turn read under another name', 'export async function templatesFor(userId: string) {}'],
    ['a second parameter', 'export async function renameTemplate(input: unknown, who: string) {}'],
    ['a typed input', 'export async function renameTemplate(input: { userId: string }) {}'],
    ['an optional input', 'export async function renameTemplate(input?: unknown) {}'],
    ['a defaulted input', 'export async function renameTemplate(input: unknown = SOMEONE) {}'],
    ['an unknown under another name', 'export async function templatesOf(userId: unknown) {}'],
    ['a rest parameter', 'export async function templatesOf(...input: unknown[]) {}'],
    ['an arrow export', 'export const templatesOf = async (who: string) => {}'],
    ['an alias export', 'export const templatesOf = readTemplatesOf'],
    ['an export list', 'async function templatesOf(who: string) {}\nexport { templatesOf }'],
    ['a default export of an expression', 'export default readTemplatesOf'],
    ['an exported class', 'export class TemplateReader {}'],
  ])('refuses %s', (_name, source) => {
    expect(signatureViolations(QUERIES, source)).not.toEqual([])
  })

  it.each([
    ['no parameter', 'export async function getMyTemplates(): Promise<void> {}'],
    ['one unknown input', 'export async function deleteTemplate(input: unknown) {}'],
    [
      'a function expression with one unknown input',
      'export const f = async function (input: unknown) {}',
    ],
    ['a function that is not exported', 'function templateCount(userId: string) {}'],
    ['exported types', 'export interface Row {}\nexport type Id = string\nexport type { Other }'],
  ])('allows %s', (_name, source) => {
    expect(signatureViolations(ACTIONS, source)).toEqual([])
  })
})
