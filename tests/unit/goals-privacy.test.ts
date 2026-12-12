import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// cybond-specs#39 slice 1: goals, measures and their entries are the owner's
// private data. No friend, profile, search or Cy module reads them (sharing is
// slice 5, through one field-by-field query), so none of those modules may
// import the owner-only goal modules or name the goal tables from the schema.
// Cy's read tool (slice 4) arrives only through `src/server/queries/cy-goals.ts`,
// a session-bound module whose shapes are built field by field. Friends see a
// shared goal's progress (slice 5) only through `src/server/queries/friend-goals.ts`,
// which only the profile page may import. The check is import-based rather than a bare
// word match, so prose such as "your goals" in a prompt never trips it.

const ROOT = path.resolve(__dirname, '../..')

const CROSS_USER_AND_CY_PATHS = [
  // Profiles, friends and search (docs/agents/profiles-visibility-friends.md).
  'src/server/queries/profile.ts',
  'src/server/queries/friends.ts',
  'src/server/actions/friends.ts',
  'src/server/actions/search.ts',
  'src/app/(app)/u',
  'src/app/(app)/friends',
  'src/components/profile',
  'src/components/friends',
  'src/components/search',
  // Cy: the chat pages and route, its prompt and context builders, its UI.
  'src/app/(app)/chat',
  'src/app/api/chat',
  'src/lib/chat',
  'src/components/chat',
  'src/server/actions/chat-mutations.ts',
] as const

// The one write Cy can lead to (slice 4): the measure proposal card calls
// `logMeasureEntry` when the PERSON presses Confirm. That single import, in
// that single file, is taken out before the scan; anything else the file
// reaches is still caught.
const CONFIRM_CARD = 'src/components/chat/measure-proposal-card.tsx'
const CONFIRM_IMPORT = "import { logMeasureEntry } from '@/server/actions/measures'"

// The one cross-user goal read (slice 5): the profile page imports the two
// friend-goals loaders, and only that line in only that file is taken out.
const PROFILE_PAGE = 'src/app/(app)/u/[username]/page.tsx'
const FRIEND_GOALS_PATH = 'src/server/queries/friend-goals'
const FRIEND_GOALS_IMPORT =
  "import { getFriendGoalPreview, getFriendGoalProgress } from '@/server/queries/friend-goals'"

/** Each file's one allowed goal import. */
const ALLOWED_IMPORT: ReadonlyMap<string, string> = new Map([
  [CONFIRM_CARD, CONFIRM_IMPORT],
  [PROFILE_PAGE, FRIEND_GOALS_IMPORT],
])

/** A file's path from the repo root, with forward slashes on every platform. */
function repoPath(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/')
}

/** A file's source as the scan reads it: its one allowed import, if any, removed. */
function scannedSource(file: string): string {
  const source = readFileSync(file, 'utf8')
  const allowed = ALLOWED_IMPORT.get(repoPath(file))
  return allowed === undefined ? source : source.replace(allowed, '')
}

/** The goal modules (owner queries, the friend read, actions, habit links, check-in values, batch writes), as repo paths without an extension. */
const GOAL_MODULE_PATHS: ReadonlySet<string> = new Set([
  'src/server/queries/goals',
  'src/server/queries/friend-goals',
  'src/server/actions/goals',
  'src/server/actions/goal-links',
  'src/server/actions/measures',
  'src/server/actions/check-in-measures',
  'src/server/goal-writes',
])
const MEASURES_ACTIONS_PATH = 'src/server/actions/measures'
const CY_GOALS_PATH = 'src/server/queries/cy-goals'
/** The Cy read's file (not its extensionless base), so a `cy-goals/index.ts` is still walked. */
const CY_GOALS_FILE = `${CY_GOALS_PATH}.ts`
/** Modules the transitive scan does not enter, with the one importer each may be skipped from (keyed by file path): Cy's session-bound read (slice 4), reached only by the chat tools module. */
const TRANSITIVE_STOP_AT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [CY_GOALS_FILE, new Set(['src/lib/chat/tools.ts'])],
])
/**
 * The one goal-table value import (an import declaration only: never a re-export) allowed in an
 * intermediate, by file (repo path with its extension), symbol and the one non-exported function
 * every reference to it must sit in: `goals` in `notGoalDoneEvent` of `src/server/core/events.ts`, inside an owner-bound
 * `NOT EXISTS (... goals.user_id = userId)` guard that blocks deleting a goal's done event and
 * returns no goal data. The walk still enters the file; any other goal import there is caught.
 */
const TRANSITIVE_ALLOWED_TABLES: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ['src/server/core/events.ts', new Map([['goals', 'notGoalDoneEvent']])],
])
/** Every root the importer scans read. */
const SCANNED_ROOTS = ['src', 'evals', 'scripts'] as const
/** Where a source with no stated file is taken to live (a cross-user module's depth). */
const FIXTURE_FILE = 'src/lib/chat/fixture.ts'
/** Every quoted literal that starts like a repo specifier (`@/`, `./`, `../`): an import, a require, a re-export, a dynamic import or a bare string alike. Backticks count only without `${}`. */
const MODULE_SPECIFIER = /(['"`])((?:@\/|\.{1,2}\/)[^'"`$\n]*)\1/g

/** Whether a specifier names a repo file (`@/` or relative) rather than a package. */
function isRepoSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('@/') ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  )
}

/** A repo specifier (`@/` or relative) as a repo path with no extension or `/index`. */
function resolveSpecifier(specifier: string, fromFile: string): string {
  let resolved: string
  if (specifier.startsWith('@/')) resolved = path.posix.normalize(`src/${specifier.slice(2)}`)
  else {
    resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier))
  }
  return resolved.replace(/\.(?:[cm]?[jt]sx?)$/, '').replace(/\/index$/, '')
}

/** The repo paths a source imports, resolved from the file it lives in. */
function importedPaths(source: string, fromFile: string = FIXTURE_FILE): string[] {
  return [...source.matchAll(MODULE_SPECIFIER)].map((match) =>
    resolveSpecifier(match[2] as string, fromFile),
  )
}

/** Whether a source, living at `fromFile`, imports the repo path `target`. */
function importsPath(source: string, target: string, fromFile?: string): boolean {
  return importedPaths(source, fromFile).includes(target)
}

const GOAL_TABLES: ReadonlySet<string> = new Set([
  'goals',
  'measures',
  'goalTargets',
  'measureEntries',
  'goalSeriesLinks',
])
const SCHEMA_IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@\/db\/schema['"]/g
const SCHEMA_MEMBER = /\bschema\.(?:goals|measures|goalTargets|measureEntries|goalSeriesLinks)\b/
const RAW_TABLE = /\b(?:measure_entries|goal_targets|goal_series_links)\b/

/** The goal tables a source names through an `@/db/schema` named import. */
function importedGoalTables(source: string): string[] {
  return [...source.matchAll(SCHEMA_IMPORT)].flatMap((match) =>
    (match[1] as string)
      .split(',')
      .map((part) =>
        part
          .trim()
          .replace(/^type\s+/, '')
          .split(/\s+as\s+/)[0]
          ?.trim(),
      )
      .filter((name): name is string => name !== undefined && GOAL_TABLES.has(name)),
  )
}

/** Why a source reaches goal data, or null when it does not. */
function goalReach(source: string, fromFile?: string): string | null {
  if (importedPaths(source, fromFile).some((found) => GOAL_MODULE_PATHS.has(found)))
    return 'imports a goal module'
  const tables = importedGoalTables(source)
  if (tables.length > 0) return `imports ${tables.join(', ')} from @/db/schema`
  if (SCHEMA_MEMBER.test(source)) return 'reads a goal table through schema.*'
  if (RAW_TABLE.test(source)) return 'names a goal table in SQL'
  return null
}

/** Source extensions and index files a repo path may resolve to, in lookup order. */
const FILE_SUFFIXES: readonly string[] = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
]
/** Imports that load an asset, not code: when nothing resolves, a leaf of the walk (neither followed nor failed on). */
const ASSET_SPECIFIER =
  /\.(?:css|scss|sass|less|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|txt|md)$/i
/** Generous time for the real-repo walk under a loaded full run. */
const TRANSITIVE_SCAN_TIMEOUT_MS = 30_000
/** One file on the walk: where it is, what it holds, and how the walk got there. */
interface WalkNode {
  readonly file: string
  readonly source: string
  readonly chain: readonly string[]
}
/** The parser's script kind for a file, from its extension (so `<T>(x) => x` is not JSX in a .ts file). */
function scriptKindOf(file: string): ts.ScriptKind {
  if (/\.[cm]?ts$/.test(file)) return ts.ScriptKind.TS
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TSX
}
/** The schema module's repo path (no extension). */
const SCHEMA_PATH = 'src/db/schema'

/** One goal table a file takes from the schema: imported for use, or passed on by a re-export. */
interface GoalTableUse {
  readonly name: string
  readonly reexport: boolean
}

/**
 * The goal tables a source (living at `file`) value-imports or value-re-exports from the schema
 * module, matched by resolved path; type-only names are left out and `export *` names them all.
 */
function valueGoalTables(source: string, file: string): GoalTableUse[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file))
  const fromSchema = (specifier: ts.Expression | undefined): boolean =>
    specifier !== undefined &&
    ts.isStringLiteral(specifier) &&
    isRepoSpecifier(specifier.text) &&
    resolveSpecifier(specifier.text, file) === SCHEMA_PATH
  const valueNames = (bindings: ts.NamedImportsOrExports): string[] =>
    bindings.elements
      .filter((element) => !element.isTypeOnly)
      .map((element) => (element.propertyName ?? element.name).text)
      .filter((name) => GOAL_TABLES.has(name))
  const uses = (names: readonly string[], reexport: boolean): GoalTableUse[] =>
    names.map((name) => ({ name, reexport }))
  // Local names a schema import binds to a goal table, so a later `export { local }` is a re-export.
  const locals = new Map<string, string>()
  for (const statement of tree.statements) {
    const bindings = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : undefined
    if (
      !ts.isImportDeclaration(statement) ||
      !fromSchema(statement.moduleSpecifier) ||
      statement.importClause?.isTypeOnly !== false ||
      bindings === undefined ||
      !ts.isNamedImports(bindings)
    )
      continue
    for (const element of bindings.elements) {
      const table = (element.propertyName ?? element.name).text
      if (!element.isTypeOnly && GOAL_TABLES.has(table)) locals.set(element.name.text, table)
    }
  }
  return tree.statements.flatMap((statement): GoalTableUse[] => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      const bindings = clause?.namedBindings
      if (!fromSchema(statement.moduleSpecifier) || clause?.isTypeOnly !== false) return []
      return bindings !== undefined && ts.isNamedImports(bindings)
        ? uses(valueNames(bindings), false)
        : []
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) return []
      const clause = statement.exportClause
      if (statement.moduleSpecifier === undefined) {
        if (clause === undefined || !ts.isNamedExports(clause)) return []
        return uses(
          clause.elements
            .filter((element) => !element.isTypeOnly)
            .map((element) => locals.get((element.propertyName ?? element.name).text))
            .filter((table): table is string => table !== undefined),
          true,
        )
      }
      if (!fromSchema(statement.moduleSpecifier)) return []
      if (clause === undefined || ts.isNamespaceExport(clause)) return uses([...GOAL_TABLES], true)
      return uses(valueNames(clause), true)
    }
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      const table = locals.get(statement.expression.text)
      return table === undefined ? [] : uses([table], true)
    }
    return []
  })
}

/** Parsed results by source text: the chains share most of their modules. */
const SPECIFIER_CACHE = new Map<string, LoadScan>()
const SOURCE_CACHE = new Map<string, string | undefined>()

/** What a source loads as values: the specifiers to follow, and loads the walk cannot follow. */
interface LoadScan {
  readonly specifiers: readonly string[]
  readonly unfollowable: readonly string[]
}

/** A call argument with parentheses, `as`, `satisfies`, `<T>` casts and `!` peeled off. */
function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = current.expression
  return current
}

/** Whether an identifier only names a member or declaration, so it is not a use of a binding. */
function isNamePosition(node: ts.Identifier): boolean {
  const parent = node.parent
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node))
  )
}

/** The loads of a source: value imports and re-exports, import(), require(); anything else fails closed. */
function valueSpecifiers(source: string, file: string): LoadScan {
  const cacheKey = `${scriptKindOf(file)}:${source}`
  const cached = SPECIFIER_CACHE.get(cacheKey)
  if (cached !== undefined) return cached
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file))
  const found: string[] = []
  const unfollowable: string[] = []
  const fail = (node: ts.Node, reason: string): void => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
    unfollowable.push(`${reason} at line ${line}`)
  }
  const typeOnly = (bindings: ts.NamedImportsOrExports | ts.NamespaceImport | undefined): boolean =>
    bindings !== undefined &&
    !ts.isNamespaceImport(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  const isRequireCallee = (node: ts.Node): boolean =>
    ts.isCallExpression(node.parent) && node.parent.expression === node
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const skip =
        clause !== undefined &&
        (clause.isTypeOnly || (clause.name === undefined && typeOnly(clause.namedBindings)))
      if (!skip) found.push(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const named = node.exportClause !== undefined && ts.isNamedExports(node.exportClause)
      const skip = node.isTypeOnly || (named && typeOnly(node.exportClause as ts.NamedExports))
      if (!skip) found.push(node.moduleSpecifier.text)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      !node.isTypeOnly
    ) {
      found.push(node.moduleReference.expression.text)
    } else if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      const isModuleRequire =
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'module' &&
        node.expression.name.text === 'require'
      if (isModuleRequire) fail(node, 'a module.require call')
      else if (isImport || isRequire) {
        const argument =
          node.arguments[0] === undefined ? undefined : unwrapExpression(node.arguments[0])
        if (argument !== undefined && ts.isStringLiteralLike(argument)) found.push(argument.text)
        else fail(node, `a non-literal ${isImport ? 'import()' : 'require()'} argument`)
      }
    } else if (ts.isIdentifier(node)) {
      if (node.text === 'createRequire') fail(node, 'a createRequire reference')
      else if (
        node.text === 'require' &&
        !isNamePosition(node) &&
        !isRequireCallee(node) &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
      )
        fail(node, 'a require reference that is not a direct call')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const scan: LoadScan = { specifiers: found, unfollowable }
  SPECIFIER_CACHE.set(cacheKey, scan)
  return scan
}

/**
 * The 1-based lines where the schema import of `table` in `source` is used outside the one
 * non-exported top-level function `functionName`. The function counts as exported by `export`,
 * `export { f }` or `export default f`, and then none of its references are inside.
 */
function escapingReferences(
  source: string,
  file: string,
  table: string,
  functionName: string,
): number[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file))
  const locals = new Set<string>()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    if (!isRepoSpecifier(statement.moduleSpecifier.text)) continue
    if (resolveSpecifier(statement.moduleSpecifier.text, file) !== SCHEMA_PATH) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements)
      if ((element.propertyName ?? element.name).text === table) locals.add(element.name.text)
  }
  const guard = tree.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === functionName,
  )
  const guardExported =
    guard !== undefined &&
    (ts.getCombinedModifierFlags(guard) & ts.ModifierFlags.Export) === 0 &&
    tree.statements.some(
      (statement) =>
        (ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier === undefined &&
          statement.exportClause !== undefined &&
          ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.some(
            (element) => (element.propertyName ?? element.name).text === functionName,
          )) ||
        (ts.isExportAssignment(statement) &&
          ts.isIdentifier(statement.expression) &&
          statement.expression.text === functionName),
    )
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      locals.has(node.text) &&
      !isNamePosition(node) &&
      !ts.isImportClause(node.parent) &&
      !(node === guard?.name)
    ) {
      const inside =
        guard !== undefined &&
        !guardExported &&
        (ts.getCombinedModifierFlags(guard) & ts.ModifierFlags.Export) === 0 &&
        node.pos >= guard.pos &&
        node.end <= guard.end
      if (!inside) lines.push(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return lines
}

/**
 * Why a module reaches goal data through the modules it value-imports or value-re-exports,
 * followed transitively (`@/` and relative specifiers; types and packages are not followed),
 * or null. Every file on a chain is checked for goal-module reaches and for goal-table value
 * imports or re-exports from the schema; a repo specifier that resolves to no file is a failure.
 * `read` returns a repo path's source, or undefined when no such file exists.
 * `stopAt` maps a sanctioned reader to the one importer that may skip it; `allowedTables` names the
 * one goal-table import (not re-export) a file may hold.
 */
function transitiveGoalReach(
  entry: string,
  entrySource: string,
  read: (file: string) => string | undefined,
  stopAt: ReadonlyMap<string, ReadonlySet<string>> = TRANSITIVE_STOP_AT,
  allowedTables: ReadonlyMap<string, ReadonlyMap<string, string>> = TRANSITIVE_ALLOWED_TABLES,
): string | null {
  const seen = new Set<string>([entry])
  const queue: WalkNode[] = [{ file: entry, source: entrySource, chain: [entry] }]
  while (queue.length > 0) {
    const { file, source, chain } = queue.shift() as WalkNode
    const tables = valueGoalTables(source, file)
      .filter((use) => use.reexport || allowedTables.get(file)?.has(use.name) !== true)
      .map((use) => use.name)
    if (tables.length > 0)
      return `${chain.join(' -> ')} (imports or re-exports ${tables.join(', ')} from @/db/schema)`
    const { specifiers, unfollowable } = valueSpecifiers(source, file)
    if (unfollowable.length > 0)
      return `${chain.join(' -> ')} (cannot follow ${unfollowable[0] as string})`
    for (const [table, functionName] of allowedTables.get(file) ?? []) {
      const [line] = escapingReferences(source, file, table, functionName)
      if (line !== undefined)
        return `${chain.join(' -> ')} (${table} is referenced outside ${functionName} at line ${line})`
    }
    for (const specifier of specifiers) {
      if (!isRepoSpecifier(specifier)) continue
      const base = resolveSpecifier(specifier, file)
      const directoryOnly = specifier === '.' || specifier === '..' || specifier.endsWith('/')
      const next = FILE_SUFFIXES.filter((suffix) => !directoryOnly || suffix.startsWith('/index'))
        .map((suffix) => `${base}${suffix}`)
        .find((candidate) => read(candidate) !== undefined)
      if (next !== undefined && stopAt.get(next)?.has(file) === true) continue
      if (seen.has(base)) continue
      seen.add(base)
      if (GOAL_MODULE_PATHS.has(base)) return `${[...chain, base].join(' -> ')} (goal module)`
      if (next === undefined && ASSET_SPECIFIER.test(specifier)) continue
      if (next === undefined) return `${file} imports ${specifier}, which resolves to no file`
      queue.push({ file: next, source: read(next) as string, chain: [...chain, next] })
    }
  }
  return null
}

/** A repo file's source, or undefined when it does not exist. */
function readRepoFile(file: string): string | undefined {
  if (SOURCE_CACHE.has(file)) return SOURCE_CACHE.get(file)
  const full = path.join(ROOT, file)
  const source = existsSync(full) && statSync(full).isFile() ? scannedSource(full) : undefined
  SOURCE_CACHE.set(file, source)
  return source
}

function sourceFiles(relative: string): string[] {
  const full = path.join(ROOT, relative)
  if (statSync(full).isFile()) return [full]
  return readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]sx?)$/.test(entry.name))
    .filter((entry) => !/\.test\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('goals privacy', () => {
  it.each(CROSS_USER_AND_CY_PATHS)('%s exists (the scan is not vacuous)', (relative) => {
    expect(existsSync(path.join(ROOT, relative))).toBe(true)
    expect(sourceFiles(relative).length).toBeGreaterThan(0)
  })

  it('no cross-user or Cy module reaches goals, measures or entries', () => {
    const offending = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles).flatMap((file) => {
      const reason = goalReach(scannedSource(file), repoPath(file))
      return reason === null ? [] : [`${repoPath(file)}: ${reason}`]
    })
    expect(offending).toEqual([])
  })

  it(
    'no cross-user or Cy module reaches goal data through a value import chain',
    () => {
      const offending = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles).flatMap((file) => {
        const reason = transitiveGoalReach(repoPath(file), scannedSource(file), readRepoFile)
        return reason === null ? [] : [`${repoPath(file)}: ${reason}`]
      })
      expect(offending).toEqual([])
    },
    TRANSITIVE_SCAN_TIMEOUT_MS,
  )

  describe('the transitive scan', () => {
    const consumer = 'src/lib/chat/fixture.ts'
    const fixture = (files: Record<string, string>) => (file: string) => files[file]
    const run = (files: Record<string, string>) =>
      transitiveGoalReach(consumer, files[consumer] as string, fixture(files))

    const GOAL_STUB = { 'src/server/queries/goals.ts': 'export const getGoals = 1' }
    const ALL_TABLES = 'goals, measures, goalTargets, measureEntries, goalSeriesLinks'
    const SCHEMA_STUB = { 'src/db/schema.ts': 'export const goals = 1' }
    const VIEW = 'src/lib/goals/view.ts'
    const viaView = (body: string, stubs: Record<string, string>): Record<string, string> => ({
      [consumer]: "import { g } from '@/lib/goals/view'",
      [VIEW]: body,
      ...stubs,
    })

    it.each([
      ['a value re-export', "export { getGoals } from '@/server/queries/goals'"],
      ['export *', "export * from '@/server/queries/goals'"],
      [
        'a value import',
        "import { getGoals } from '@/server/queries/goals'\nexport const g = getGoals",
      ],
      [
        'a mixed type and value import',
        "import { type A, getGoals } from '@/server/queries/goals'",
      ],
      ['a default import with type names', "import d, { type A } from '@/server/queries/goals'"],
      ['a dynamic import', "export const g = () => import('@/server/queries/goals')"],
      ['a require call', "export const g = require('@/server/queries/goals')"],
      ['an import-equals require', "import g = require('@/server/queries/goals')"],
      [
        'a dynamic import with options',
        "export const m = () => import('@/server/queries/goals', { with: {} })",
      ],
    ])('catches %s in an intermediate as a goal module', (_name, body) => {
      expect(run(viaView(body, GOAL_STUB))).toBe(
        `${consumer} -> ${VIEW} -> src/server/queries/goals (goal module)`,
      )
    })

    it.each([
      ['a goal table import', "import { goals } from '@/db/schema'", 'goals'],
      ['a named re-export of a goal table', "export { goals } from '@/db/schema'", 'goals'],
      [
        'a renamed re-export of a goal table',
        "export { measures as m } from '@/db/schema'",
        'measures',
      ],
      [
        'export * from the schema',
        "export * from '@/db/schema'",
        'goals, measures, goalTargets, measureEntries, goalSeriesLinks',
      ],
      [
        'export * as ns from the schema',
        "export * as db from '@/db/schema'",
        'goals, measures, goalTargets, measureEntries, goalSeriesLinks',
      ],
      ['a relative schema path', "export { goalTargets } from '../../db/schema'", 'goalTargets'],
      ['a schema path with an extension', "import { goals } from '@/db/schema.ts'", 'goals'],
    ])('catches %s in an intermediate as a goal table', (_name, body, tables) => {
      expect(run(viaView(body, SCHEMA_STUB))).toBe(
        `${consumer} -> ${VIEW} (imports or re-exports ${tables} from @/db/schema)`,
      )
    })

    it('is not fooled by a generic arrow or an angle-bracket cast ahead of a goal reach', () => {
      const body = (head: string) =>
        `${head}\nexport { getGoals } from '@/server/queries/goals'\nexport const m = () => import('@/server/queries/goals')`
      for (const head of [
        'export const id = <T,>(x: T): T => x',
        'export const id = <T>(x: T): T => x',
        'export const n = <number>1',
      ]) {
        expect(run(viaView(body(head), GOAL_STUB))).toBe(
          `${consumer} -> ${VIEW} -> src/server/queries/goals (goal module)`,
        )
      }
      expect(
        run(
          viaView(`export const id = <T>(x: T): T => x\nexport * from '@/db/schema'`, SCHEMA_STUB),
        ),
      ).toBe(`${consumer} -> ${VIEW} (imports or re-exports ${ALL_TABLES} from @/db/schema)`)
      // In a .tsx or .jsx file the same text is JSX, so the walk must not choke on it either.
      expect(
        transitiveGoalReach(
          'src/components/chat/x.tsx',
          "export const a = <div>{'x'}</div>\nexport * from '@/server/queries/goals'",
          fixture(GOAL_STUB),
        ),
      ).toBe('src/components/chat/x.tsx -> src/server/queries/goals (goal module)')
    })

    it('follows `.` and `..` as repo paths, and treats assets as leaves', () => {
      const files = {
        [consumer]: "import { a } from '.'\nimport '../x.css'\nimport d from './data.json'",
        'src/lib/chat/index.ts': "export * from '..'",
        'src/lib/index.ts': "export * from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/chat/index.ts -> src/lib/index.ts -> src/server/queries/goals (goal module)`,
      )
      expect(run({ [consumer]: "import '../x.css'\nimport './data.json'" })).toBeNull()
    })

    it('follows a chain of re-exports, relative and aliased, through an index file', () => {
      const files = {
        [consumer]: "export * from '../goals'",
        'src/lib/goals/index.ts': "export { x } from './view'",
        'src/lib/goals/view.ts': "export * from '../../server/actions/goals'",
        'src/server/actions/goals.ts': '',
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/goals/index.ts -> src/lib/goals/view.ts -> src/server/actions/goals (goal module)`,
      )
    })

    it.each([
      ['import type', "import type { Goal } from '@/server/queries/goals'"],
      ['export type', "export type { Goal } from '@/server/queries/goals'"],
      ['export type *', "export type * from '@/server/queries/goals'"],
      ['all-type specifiers', "import { type Goal, type Row } from '@/server/queries/goals'"],
      ['type-only re-export specifiers', "export { type Goal } from '@/server/queries/goals'"],
    ])('does not flag %s', (_name, body) => {
      const files = {
        [consumer]: "import { g } from '@/lib/goals/view'",
        'src/lib/goals/view.ts': body,
      }
      expect(run(files)).toBeNull()
    })

    it('ignores packages', () => {
      expect(run({ [consumer]: "import 'zod'\nimport '@scope/pkg'" })).toBeNull()
    })

    it('allows only the named goal table import in the named file, and still walks it', () => {
      const core = 'src/server/core/events.ts'
      const files = (body: string) => ({
        [consumer]: "import { e } from '@/server/core/events'",
        [core]: body,
        ...SCHEMA_STUB,
        ...GOAL_STUB,
      })
      const reason = (tables: string) =>
        `${consumer} -> ${core} (imports or re-exports ${tables} from @/db/schema)`
      expect(run(files("import { events, goals } from '@/db/schema'"))).toBeNull()
      expect(run(files("import { goals as g } from '@/db/schema'"))).toBeNull()
      expect(run(files("import { goals, measures } from '@/db/schema'"))).toBe(reason('measures'))
      expect(
        run(
          files(
            "import { goals } from '@/db/schema'\nimport { getGoals } from '@/server/queries/goals'",
          ),
        ),
      ).toBe(`${consumer} -> ${core} -> src/server/queries/goals (goal module)`)
      expect(
        run({
          ...files("import { x } from './more'"),
          'src/server/core/more.ts': "export { getGoals } from '@/server/queries/goals'",
        }),
      ).toBe(
        `${consumer} -> ${core} -> src/server/core/more.ts -> src/server/queries/goals (goal module)`,
      )
    })

    it('does not let the allowed file pass the allowed table on', () => {
      const core = 'src/server/core/events.ts'
      const files = (body: string) => ({
        [consumer]: "import { e } from '@/server/core/events'",
        [core]: body,
        ...SCHEMA_STUB,
      })
      const reason = `${consumer} -> ${core} (imports or re-exports goals from @/db/schema)`
      expect(run(files("export { goals } from '@/db/schema'"))).toBe(reason)
      expect(run(files("import { goals } from '@/db/schema'\nexport { goals }"))).toBe(reason)
      expect(run(files("import { goals as g } from '@/db/schema'\nexport { g as mine }"))).toBe(
        reason,
      )
      expect(run(files("import { goals as g } from '@/db/schema'\nexport default g"))).toBe(reason)
    })

    describe('the core/events allowance holds only inside notGoalDoneEvent', () => {
      const core = 'src/server/core/events.ts'
      const guardFn =
        'function notGoalDoneEvent(userId: string) {\n  return sql`${goals.userId} = ${userId} ${goals}`\n}'
      const withImport = (rest: string) => ({
        [consumer]: "import { e } from '@/server/core/events'",
        [core]: `import { events, goals } from '@/db/schema'\n${rest}`,
        ...SCHEMA_STUB,
      })
      const escape = (line: number) =>
        `${consumer} -> ${core} (goals is referenced outside notGoalDoneEvent at line ${line})`

      it('passes the clean file', () => {
        expect(
          run(withImport(`${guardFn}\nexport const d = () => notGoalDoneEvent('u')`)),
        ).toBeNull()
      })

      it.each([
        ['an exported constant', 'export const t = goals', 5],
        ['an exported object holding it', 'export default { goals }', 5],
        ['an exported function returning it', 'export function t() {\n  return goals\n}', 6],
        ['a local copy that is exported', 'const g = goals\nexport { g }', 5],
      ])('fails on %s, naming the line', (_name, rest, line) => {
        expect(run(withImport(`${guardFn}\n${rest}`))).toBe(escape(line))
      })

      it('fails on a reference when the guard function is exported', () => {
        expect(run(withImport(`export ${guardFn}`))).toBe(escape(3))
        expect(run(withImport(`${guardFn}\nexport { notGoalDoneEvent }`))).toBe(escape(3))
        expect(run(withImport(`${guardFn}\nexport default notGoalDoneEvent`))).toBe(escape(3))
      })
    })

    describe('loads the walk cannot follow fail closed', () => {
      const fails = (body: string, reason: string, line = 1) =>
        expect(run(viaView(body, GOAL_STUB))).toBe(
          `${consumer} -> ${VIEW} (cannot follow ${reason} at line ${line})`,
        )

      it('fails on a non-literal import() or require() argument', () => {
        fails(
          "export const m = (n: string) => import('@/server/' + n)",
          'a non-literal import() argument',
        )
        fails(
          'export const m = (n: string) => import(`@/server/${n}`)',
          'a non-literal import() argument',
        )
        fails('export const m = (n: string) => import(n)', 'a non-literal import() argument')
        fails('export const m = (n: string) => require(n)', 'a non-literal require() argument')
        fails(
          "\nexport const m = (n: string) => require('@/' + n)",
          'a non-literal require() argument',
          2,
        )
        fails('export const m = () => import()', 'a non-literal import() argument')
      })

      it('fails on a bare require, createRequire or module.require', () => {
        fails('export const r = require', 'a require reference that is not a direct call')
        fails(
          "export const r = (require)('@/server/queries/goals')",
          'a require reference that is not a direct call',
        )
        fails("import { createRequire } from 'node:module'", 'a createRequire reference')
        fails("export const r = module.require('@/server/queries/goals')", 'a module.require call')
      })

      it('follows parenthesised, cast and non-null literals instead of failing', () => {
        for (const body of [
          "export const m = () => import(('@/server/queries/goals'))",
          "export const m = () => import('@/server/queries/goals' as string)",
          "export const m = () => require('@/server/queries/goals' as const)",
          "export const m = () => require(('@/server/queries/goals')!)",
          "export const m = () => import('@/server/queries/goals' satisfies string)",
        ])
          expect(run(viaView(body, GOAL_STUB))).toBe(
            `${consumer} -> ${VIEW} -> src/server/queries/goals (goal module)`,
          )
      })

      it('is not tripped by a member or a local named require', () => {
        expect(
          run(viaView('export const a = { require: 1 }\nexport const b = a.require', GOAL_STUB)),
        ).toBeNull()
      })
    })

    it('resolves `.` and `..` as directories, never as a sibling file', () => {
      const files = {
        [consumer]: "import { a } from '.'",
        'src/lib/chat.ts': 'export const clean = 1',
        'src/lib/chat/index.ts': "export * from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/chat/index.ts -> src/server/queries/goals (goal module)`,
      )
      expect(
        run({
          ...files,
          [consumer]: "import { a } from '..'",
          'src/lib/index.ts': 'export const c = 1',
          'src/lib/chat/index.ts': '',
        }),
      ).toBeNull()
      expect(
        run({ [consumer]: "import { a } from '.'", 'src/lib/chat.ts': 'export const c = 1' }),
      ).toBe(`${consumer} imports ., which resolves to no file`)
    })

    it('walks a cy-goals/index.ts, since only the cy-goals.ts file is sanctioned', () => {
      const files = {
        'src/lib/chat/tools.ts': "import { c } from '@/server/queries/cy-goals'",
        'src/server/queries/cy-goals/index.ts': "export * from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(
        transitiveGoalReach(
          'src/lib/chat/tools.ts',
          files['src/lib/chat/tools.ts'],
          fixture(files),
        ),
      ).toBe(
        'src/lib/chat/tools.ts -> src/server/queries/cy-goals/index.ts -> src/server/queries/goals (goal module)',
      )
    })

    it('catches a second importer of the Cy read even when the chat tools module is walked first', () => {
      const files = {
        [consumer]: "import './tools'\nimport './other'",
        'src/lib/chat/tools.ts': "import { c } from '@/server/queries/cy-goals'",
        'src/lib/chat/other.ts': "import { c } from '@/server/queries/cy-goals'",
        'src/server/queries/cy-goals.ts': "import { getGoals } from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/chat/other.ts -> src/server/queries/cy-goals.ts -> src/server/queries/goals (goal module)`,
      )
    })

    it('enters the sanctioned Cy read only from the chat tools module', () => {
      const cy = 'src/server/queries/cy-goals.ts'
      const files: Record<string, string> = {
        'src/lib/chat/tools.ts': "import { c } from '@/server/queries/cy-goals'",
        'src/lib/chat/other.ts': "import { c } from '@/server/queries/cy-goals'",
        [cy]: "import { getGoals } from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      const from = (file: string) =>
        transitiveGoalReach(file, files[file] as string, fixture(files))
      expect(from('src/lib/chat/tools.ts')).toBeNull()
      expect(from('src/lib/chat/other.ts')).toBe(
        `src/lib/chat/other.ts -> ${cy} -> src/server/queries/goals (goal module)`,
      )
    })

    it('follows template-literal import() and require() calls', () => {
      for (const body of [
        'export const m = () => import(`@/server/queries/goals`)',
        'export const m = require(`@/server/queries/goals`)',
      ])
        expect(run(viaView(body, GOAL_STUB))).toBe(
          `${consumer} -> ${VIEW} -> src/server/queries/goals (goal module)`,
        )
    })

    it('resolves every index file extension', () => {
      for (const index of ['jsx', 'mts', 'cts', 'cjs'])
        expect(
          run({
            [consumer]: "import './d'",
            [`src/lib/chat/d/index.${index}`]: "export * from '@/server/queries/goals'",
            ...GOAL_STUB,
          }),
        ).toBe(
          `${consumer} -> src/lib/chat/d/index.${index} -> src/server/queries/goals (goal module)`,
        )
    })

    it('catches a schema re-export in the consumer itself, and ignores non-goal and type-only ones', () => {
      expect(
        transitiveGoalReach(consumer, "export * from '@/db/schema'", fixture(SCHEMA_STUB)),
      ).toBe(
        `${consumer} (imports or re-exports goals, measures, goalTargets, measureEntries, goalSeriesLinks from @/db/schema)`,
      )
      const files = {
        [consumer]: "import { g } from '@/lib/goals/view'",
        'src/lib/goals/view.ts':
          "export { events } from '@/db/schema'\nexport type { goals } from '@/db/schema'\nexport { type goals as g } from '@/db/schema'\nimport type { goals as t } from '@/db/schema'",
        'src/db/schema.ts': 'export const goals = 1',
      }
      expect(run(files)).toBeNull()
    })

    it('resolves an asset-looking specifier to a code file first, and only then treats it as a leaf', () => {
      const files = {
        [consumer]: "import './notes.md'",
        'src/lib/chat/notes.md.ts': "export * from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/chat/notes.md.ts -> src/server/queries/goals (goal module)`,
      )
      expect(run({ [consumer]: "import './notes.md'" })).toBeNull()
    })

    it('parses a .tsx file as TSX, not TS', () => {
      const source = "export const a = <b>don't</b>; export * from '@/server/queries/goals'"
      expect(transitiveGoalReach('src/components/chat/x.tsx', source, fixture(GOAL_STUB))).toBe(
        'src/components/chat/x.tsx -> src/server/queries/goals (goal module)',
      )
    })

    it('fails on a repo specifier that resolves to no file, naming importer and specifier', () => {
      const files = { [consumer]: "import { a } from './nope'" }
      expect(run(files)).toBe(`${consumer} imports ./nope, which resolves to no file`)
    })

    it('resolves .mts and index.js files', () => {
      const files = {
        [consumer]: "import './a'\nimport './b'",
        'src/lib/chat/a.mts': "export * from '@/server/queries/goals'",
        'src/lib/chat/b/index.js': '',
      }
      expect(run({ ...files, ...GOAL_STUB })).toBe(
        `${consumer} -> src/lib/chat/a.mts -> src/server/queries/goals (goal module)`,
      )
      expect(run({ ...files, 'src/lib/chat/a.mts': '' })).toBeNull()
    })

    it('terminates on an import cycle', () => {
      const files = {
        [consumer]: "import './a'",
        'src/lib/chat/a.ts': "import './fixture'",
      }
      expect(run(files)).toBeNull()
    })
  })

  it("the confirm card's one goal import is logMeasureEntry, and no other chat file has it", () => {
    const card = readFileSync(path.join(ROOT, CONFIRM_CARD), 'utf8')
    expect(card.split(CONFIRM_IMPORT)).toHaveLength(2)
    expect(goalReach(card.replace(CONFIRM_IMPORT, ''), CONFIRM_CARD)).toBeNull()
    const importers = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles)
      .filter((file) =>
        importsPath(readFileSync(file, 'utf8'), MEASURES_ACTIONS_PATH, repoPath(file)),
      )
      .map((file) => repoPath(file))
    expect(importers).toEqual([CONFIRM_CARD])
  })

  it('the exception is one import wide: a second goal import in the card is still caught', () => {
    const widened = `${CONFIRM_IMPORT}\nimport { deleteMeasureEntry } from '@/server/actions/measures'`
    expect(goalReach(widened.replace(CONFIRM_IMPORT, ''))).not.toBeNull()
    expect(
      goalReach(
        "import { logMeasureEntry, deleteMeasureEntry } from '@/server/actions/measures'".replace(
          CONFIRM_IMPORT,
          '',
        ),
      ),
    ).not.toBeNull()
  })

  it("Cy's one goal read is a plain, session-bound module that takes no user id", () => {
    const source = readFileSync(path.join(ROOT, 'src/server/queries/cy-goals.ts'), 'utf8')
    expect(source).not.toMatch(/['"]use server['"]/)
    expect(source).not.toMatch(/\buserId\b\s*[:,)]/)
    expect(source).not.toMatch(/from\s*['"]@\/db(?:\/schema)?['"]/)
    expect(source).toMatch(/export async function getCyGoals\(\)/)
  })

  it('only the chat tools module reads goals for Cy', () => {
    const readers = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles)
      .filter((file) => importsPath(readFileSync(file, 'utf8'), CY_GOALS_PATH, repoPath(file)))
      .map((file) => repoPath(file))
    expect(readers).toEqual(['src/lib/chat/tools.ts'])
  })

  it('the profile page holds the one friend-goals import, and no other source file has it', () => {
    const page = readFileSync(path.join(ROOT, PROFILE_PAGE), 'utf8')
    expect(page.split(FRIEND_GOALS_IMPORT)).toHaveLength(2)
    expect(goalReach(page.replace(FRIEND_GOALS_IMPORT, ''), PROFILE_PAGE)).toBeNull()
    const importers = SCANNED_ROOTS.flatMap(sourceFiles)
      .filter((file) => importsPath(readFileSync(file, 'utf8'), FRIEND_GOALS_PATH, repoPath(file)))
      .map((file) => repoPath(file))
    expect(importers).toEqual([PROFILE_PAGE])
  })

  it('the page exception is one import wide: a widened or second goal import is still caught', () => {
    const second = `${FRIEND_GOALS_IMPORT}\nimport { getGoals } from '@/server/queries/goals'`
    expect(goalReach(second.replace(FRIEND_GOALS_IMPORT, ''))).not.toBeNull()
    const widened =
      "import { getFriendGoalPreview, getFriendGoalProgress, sharedGoals } from '@/server/queries/friend-goals'"
    expect(goalReach(widened.replace(FRIEND_GOALS_IMPORT, ''))).not.toBeNull()
    const dynamic = `${FRIEND_GOALS_IMPORT}\nconst m = await import('@/server/queries/friend-goals')`
    expect(goalReach(dynamic.replace(FRIEND_GOALS_IMPORT, ''))).not.toBeNull()
  })

  it('the friend goal read is a plain module, never a server action', () => {
    const source = readFileSync(path.join(ROOT, `${FRIEND_GOALS_PATH}.ts`), 'utf8')
    expect(source).not.toMatch(/['"]use server['"]/)
    expect(source).not.toMatch(/['"]use client['"]/)
    expect(source).toMatch(/export async function getFriendGoalProgress\(profileUserId: string\)/)
    expect(source).toMatch(/export async function getFriendGoalPreview\(\)/)
  })

  it.each([
    "import { getGoals } from '@/server/queries/goals'",
    "import { getFriendGoalProgress } from '@/server/queries/friend-goals'",
    "import { createGoal } from '@/server/actions/goals'",
    "import { logMeasureEntry } from '@/server/actions/measures'",
    "import { linkSeries } from '@/server/actions/goal-links'",
    "import { logCheckInMeasures } from '@/server/actions/check-in-measures'",
    "import { writeNewGoal } from '@/server/goal-writes'",
    "const m = await import('@/server/queries/goals')",
    "import { events, measureEntries } from '@/db/schema'",
    "import {\n  users,\n  goals as g,\n} from '@/db/schema'",
    "import type { goalTargets } from '@/db/schema'",
    'db.select().from(schema.measures)',
    'sql`select * from measure_entries`',
  ])('the scan catches %s', (source) => {
    expect(goalReach(source)).not.toBeNull()
  })

  it.each([
    ["import { getGoals } from './goals'", 'src/server/queries/x.ts'],
    ["import { getFriendGoalProgress } from './friend-goals'", 'src/server/queries/x.ts'],
    ["export * from '../queries/friend-goals'", 'src/server/actions/x.ts'],
    ["const m = await import('../goal-writes.ts')", 'src/server/queries/x.ts'],
    ["import { createGoal } from '../server/actions/goals'", 'src/lib/x.ts'],
    ["import '../src/server/actions/measures'", 'scripts/x.ts'],
    ["const m = require('@/server/queries/friend-goals')", 'src/lib/x.ts'],
    ["import m = require('./goals')", 'src/server/queries/x.ts'],
    ["const p = '@/server/queries/goals'", 'src/lib/x.ts'],
    ['const m = await import(`./goals`)', 'src/server/queries/x.ts'],
    ["import { getGoals } from '@/server/actions/../queries/goals'", 'src/lib/x.ts'],
    ["import { getGoals } from '@/server//queries/goals'", 'src/lib/x.ts'],
    ["import { writeNewGoal } from '../../src/server/goal-writes'", 'evals/cy/x.ts'],
  ])('the scan catches the relative import %s in %s', (source, file) => {
    expect(goalReach(source, file)).not.toBeNull()
  })

  it.each([
    ["import { x } from './goals-label'", 'src/server/queries/x.ts'],
    ["import { x } from './goals'", 'src/lib/x.ts'],
    ["import { x } from '../lib/goals/status'", 'src/server/x.ts'],
  ])('the scan ignores the relative import %s in %s', (source, file) => {
    expect(goalReach(source, file)).toBeNull()
  })

  it('the scan covers src, evals and scripts', () => {
    for (const root of SCANNED_ROOTS) expect(sourceFiles(root).length).toBeGreaterThan(0)
  })

  it.each([
    '// Cy helps you plan around your goals and measures',
    "const prompt = 'Ask about your goals'",
    "import { events, users } from '@/db/schema'",
    "import { goalsLabel } from '@/lib/copy'",
    "import { computeTargetStatus } from '@/lib/goals/status'",
    // Cy's one read (slice 4): the field-by-field, session-bound query module.
    "import { getCyGoals } from '@/server/queries/cy-goals'",
  ])('the scan ignores %s', (source) => {
    expect(goalReach(source)).toBeNull()
  })
})
