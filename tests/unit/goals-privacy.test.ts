import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import * as drizzleConditionExports from 'drizzle-orm/sql/expressions/conditions'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// cybond-specs#39 slice 1: goals, measures and their entries are the owner's
// private data. No friend, profile, search or Cy module reads them (sharing is
// slice 5, through one field-by-field query), so none of those modules may
// import the owner-only goal modules, name the goal tables from the schema, or read them through
// drizzle's relational API (`db.query.goals`), which needs no table import at all.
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
  // The day check-in prompt Cy is handed by the chat page.
  'src/lib/day-check-in.ts',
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
 * The one SQL a guard may return: `<texts[0]>${table}<texts[1]>${table.tie}<texts[2]>${outer.column}
 * <texts[3]>${table.userId}<texts[4]>${userId}<texts[5]>`, its text compared by `sqlWords`. One row
 * of the guarded table per outer row, bound to the caller's user id, read as one bit.
 */
interface GuardPin {
  /** The SQL text around the five values, lower case with each run of whitespace one space. */
  readonly texts: readonly string[]
  /** The guarded table's column the outer row's column must equal. */
  readonly tie: string
  /** The schema table (its export name) whose column the tie is compared with. */
  readonly outer: string
  /** That table's column. */
  readonly outerColumn: string
}

/** Where an allowed goal table may be referenced: one guard function, and the one function that may call it. */
interface GuardAllowance {
  /** The non-exported top-level function every reference to the table must sit in. */
  readonly guard: string
  /** The top-level function the guard may be called from, with that function's own first parameter. */
  readonly caller: string
  /** The top-level functions `caller` may be called from, each with its own first parameter first. */
  readonly entries: readonly string[]
  /** The one SQL the guard may return. */
  readonly pin: GuardPin
}

/** `NOT EXISTS (SELECT 1 FROM t WHERE t.tie = outer.column AND t.user_id = userId)`: a WHERE guard. */
const NOT_EXISTS_TEXTS: readonly string[] = [
  'not exists (select 1 from ',
  ' where ',
  ' = ',
  ' and ',
  ' = ',
  ')',
]
/** `EXISTS (SELECT 1 FROM t WHERE t.tie = outer.column AND t.user_id = userId)`: one bit. */
const EXISTS_TEXTS: readonly string[] = [
  'exists (select 1 from ',
  ' where ',
  ' = ',
  ' and ',
  ' = ',
  ')',
]

/**
 * The goal-table value imports (import declarations only: never a re-export) allowed in an
 * intermediate, by file (repo path with its extension), symbol and guard. Each guard reads one bit
 * per outer row (whether a goal row of `userId`'s ties to it) for whatever `userId` it is handed,
 * so it is called only from its one caller with that function's own user id parameter, and that
 * caller is called only from its `entries`, each with that function's own user id parameter
 * first. Each guard must be one `return sql`...`` matching its `pin`, naming the table only as a
 * template value or a column of it. The walk still enters the file; any other goal import there
 * is caught.
 *
 * - `goals` in `notGoalDoneEvent` of `src/server/core/events.ts` (#667): a
 *   `NOT EXISTS (... goals.user_id = userId)` that blocks deleting a goal's done event, called
 *   from `deletableEvent`, which is called only from `deleteEventFor`.
 * - #377, director ruling ("#377 collapse guard: allowed, same shape as #667"): `goals` in
 *   `goalDoneTie` and `goal_series_links` in `goalSeriesTie` of
 *   `src/server/google-import/collapse.ts`, each an `EXISTS` over its own table, called from
 *   `readDuplicates`, which folds the bit into the link's one data bit: a row that is a goal's done
 *   event, or a series linked to a goal, is kept or detached, never retired. `readDuplicates` is
 *   called only from `collapseDuplicates`. Only the two tables, no wildcard; the bit reaches no
 *   tool output, Cy context, log or report.
 */
const TRANSITIVE_ALLOWED_TABLES: ReadonlyMap<string, ReadonlyMap<string, GuardAllowance>> = new Map(
  [
    [
      'src/server/core/events.ts',
      new Map([
        [
          'goals',
          {
            guard: 'notGoalDoneEvent',
            caller: 'deletableEvent',
            entries: ['deleteEventFor'],
            pin: {
              texts: NOT_EXISTS_TEXTS,
              tie: 'doneEventId',
              outer: 'events',
              outerColumn: 'id',
            },
          },
        ],
      ]),
    ],
    [
      'src/server/google-import/collapse.ts',
      new Map([
        [
          'goals',
          {
            guard: 'goalDoneTie',
            caller: 'readDuplicates',
            entries: ['collapseDuplicates'],
            pin: { texts: EXISTS_TEXTS, tie: 'doneEventId', outer: 'events', outerColumn: 'id' },
          },
        ],
        [
          'goalSeriesLinks',
          {
            guard: 'goalSeriesTie',
            caller: 'readDuplicates',
            entries: ['collapseDuplicates'],
            pin: { texts: EXISTS_TEXTS, tie: 'seriesId', outer: 'eventSeries', outerColumn: 'id' },
          },
        ],
      ]),
    ],
  ],
)
/** The core/events guard's allowance (#667). */
const DONE_EVENT_GUARD = TRANSITIVE_ALLOWED_TABLES.get('src/server/core/events.ts')!.get('goals')!

/**
 * The goal reads of a file the walk does not reach, held on the real file all the same by the
 * walk's own checks (#770): no reference to `table` outside `guard` and `reader`, both declared
 * exactly as pinned over their pinned imports, the guard called only in `caller` with that
 * function's own user id and its bit folded into a condition, `caller` named only as a direct
 * callee, and `caller` and `reader` called only in `entries`, each with that function's own user
 * id first.
 */
interface HeldGoalReads {
  /** The schema table (its export name) the file value-imports. */
  readonly table: string
  /** The non-exported top-level function whose bit must fold into a condition. */
  readonly guard: string
  /** The top-level function the guard may be called from, with its own first parameter. */
  readonly caller: string
  /** The non-exported top-level function that reads the table for a boolean beside the guard. */
  readonly reader: string
  /** The argument count every call of `reader` has. */
  readonly readerArity: number
  /** The top-level functions `caller` and `reader` may be called from, with their own first parameter first. */
  readonly entries: readonly string[]
  /** The whole declaration of `guard` and of `reader`, compared token for token (`sourceTokens`). */
  readonly declarations: ReadonlyMap<string, string>
  /** Each name those declarations use, with the module (`drizzle-orm`, or a repo path) it comes from. */
  readonly imports: ReadonlyMap<string, string>
}

/**
 * - `src/server/core/check-ins.ts` (#770): `notGoalDoneEvent` is the done-event rule in an
 *   unattended status UPDATE's own WHERE (`updateStatus`, spread in through its `goalRule`
 *   array), and `anyGoalDoneEvent` reads, only after a refused UPDATE, whether a goal of the
 *   caller's names one of the ids, to tell `GOAL_DONE_CHECK_IN_ERROR` from the window refusal.
 *   Both run only from `saveDayCheckInFor`, which takes the caller's user id by design
 *   (docs/agents/mcp-core.md). The file stays out of `TRANSITIVE_ALLOWED_TABLES`, so a walk that
 *   ever reaches it still fails on the import itself.
 */
const HELD_GOAL_READS: ReadonlyMap<string, HeldGoalReads> = new Map([
  [
    'src/server/core/check-ins.ts',
    {
      table: 'goals',
      guard: 'notGoalDoneEvent',
      caller: 'updateStatus',
      reader: 'anyGoalDoneEvent',
      readerArity: 2,
      entries: ['saveDayCheckInFor'],
      declarations: new Map([
        [
          'notGoalDoneEvent',
          'function notGoalDoneEvent(userId: string): SQL { return notExists(db.select({ id: goals.id }).from(goals).where(and(eq(goals.doneEventId, events.id), eq(goals.userId, userId)))) }',
        ],
        [
          'anyGoalDoneEvent',
          'async function anyGoalDoneEvent(userId: string, ids: readonly string[]): Promise<boolean> { const naming = await db.select({ eventId: goals.doneEventId }).from(goals).where(and(eq(goals.userId, userId), inArray(goals.doneEventId, [...ids]))) return naming.length > 0 }',
        ],
      ]),
      imports: new Map([
        ['notExists', 'drizzle-orm'],
        ['and', 'drizzle-orm'],
        ['eq', 'drizzle-orm'],
        ['inArray', 'drizzle-orm'],
        ['db', 'src/db'],
        ['goals', 'src/db/schema'],
        ['events', 'src/db/schema'],
      ]),
    },
  ],
])
/** The check-ins core's held reads (#770). */
const CHECK_IN_READS = HELD_GOAL_READS.get('src/server/core/check-ins.ts')!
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
  return relationalGoalReads(source, fromFile ?? FIXTURE_FILE)[0] ?? null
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
/** A generous bound for a linear SQL scan of a long text (a quadratic one took over 15 s). */
const LINEAR_SCAN_BOUND_MS = 3_000
/** Time a slow SQL scan may take before it fails on its bound rather than the default timeout. */
const SLOW_SCAN_TIMEOUT_MS = 60_000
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
/**
 * Results by file, then by source text (fixtures hand a path sources of their own). Every entry's
 * walk re-visits the modules the others share, so each file is parsed and each rule run once.
 */
type SourceCache<T> = Map<string, Map<string, T>>
/** `compute()`'s result for a file and source: computed on the first call, then reused. */
function cachedFor<T>(cache: SourceCache<T>, file: string, source: string, compute: () => T): T {
  let bySource = cache.get(file)
  if (bySource === undefined) {
    bySource = new Map()
    cache.set(file, bySource)
  }
  if (bySource.has(source)) return bySource.get(source) as T
  const result = compute()
  bySource.set(source, result)
  return result
}
const TREE_CACHE: SourceCache<ts.SourceFile> = new Map()
/** A source parsed as `file` (its script kind from the extension), once per file and source. */
function parsed(source: string, file: string): ts.SourceFile {
  return cachedFor(TREE_CACHE, file, source, () =>
    ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file)),
  )
}
/** The schema module's repo path (no extension). */
const SCHEMA_PATH = 'src/db/schema'

/**
 * How a file's goal-table use may be allowed: a named import by `allowedTables`, a namespace or
 * default import of the schema only in the db module (handed to drizzle()), a re-export or a
 * dynamic load of the schema never.
 */
type GoalTableAllowance = 'table' | 'namespace' | 'none'

/** One goal table a file takes from the schema: imported for use, or passed on by a re-export. */
interface GoalTableUse {
  readonly name: string
  readonly allowance: GoalTableAllowance
}

/** The one file whose schema namespace import is allowed, when drizzle() alone receives it. */
const SCHEMA_NAMESPACE_FILE = 'src/db/index.ts'

/** Whether a string literal names the schema module (resolved from `file`). */
function namesSchema(specifier: ts.Node | undefined, file: string): boolean {
  return (
    specifier !== undefined &&
    ts.isStringLiteralLike(specifier) &&
    isRepoSpecifier(specifier.text) &&
    resolveSpecifier(specifier.text, file) === SCHEMA_PATH
  )
}

/** Whether a call is `import(...)` or `require(...)`. */
function isLoadCall(node: ts.CallExpression): boolean {
  return (
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require')
  )
}

const GOAL_TABLE_CACHE: SourceCache<readonly GoalTableUse[]> = new Map()
/**
 * The goal tables a source (living at `file`) value-imports or value-re-exports from the schema
 * module, matched by resolved path; type-only names are left out, and `export *`, a namespace or
 * default import, and a `require`, `import()` or `import =` of the schema name them all.
 */
function valueGoalTables(source: string, file: string): readonly GoalTableUse[] {
  return cachedFor(GOAL_TABLE_CACHE, file, source, () => scanGoalTables(source, file))
}
/** `valueGoalTables`, uncached. */
function scanGoalTables(source: string, file: string): GoalTableUse[] {
  const tree = parsed(source, file)
  const fromSchema = (specifier: ts.Expression | undefined): boolean =>
    specifier !== undefined && ts.isStringLiteral(specifier) && namesSchema(specifier, file)
  const valueNames = (bindings: ts.NamedImportsOrExports): string[] =>
    bindings.elements
      .filter((element) => !element.isTypeOnly)
      .map((element) => (element.propertyName ?? element.name).text)
      .filter((name) => GOAL_TABLES.has(name))
  const uses = (names: readonly string[], allowance: GoalTableAllowance): GoalTableUse[] =>
    names.map((name) => ({ name, allowance }))
  // A require, import() or import = of the schema, anywhere in the file, loads every table.
  const loads: GoalTableUse[] = []
  const findLoads = (node: ts.Node): void => {
    const loaded =
      (ts.isCallExpression(node) &&
        isLoadCall(node) &&
        node.arguments[0] !== undefined &&
        namesSchema(unwrapExpression(node.arguments[0]), file)) ||
      (ts.isImportEqualsDeclaration(node) &&
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        namesSchema(node.moduleReference.expression, file))
    if (loaded) loads.push(...uses([...GOAL_TABLES], 'none'))
    ts.forEachChild(node, findLoads)
  }
  findLoads(tree)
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
  const declared = tree.statements.flatMap((statement): GoalTableUse[] => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      const bindings = clause?.namedBindings
      if (!fromSchema(statement.moduleSpecifier) || clause?.isTypeOnly !== false) return []
      const whole =
        clause.name !== undefined || (bindings !== undefined && ts.isNamespaceImport(bindings))
      return [
        ...(whole ? uses([...GOAL_TABLES], 'namespace') : []),
        ...(bindings !== undefined && ts.isNamedImports(bindings)
          ? uses(valueNames(bindings), 'table')
          : []),
      ]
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
          'none',
        )
      }
      if (!fromSchema(statement.moduleSpecifier)) return []
      if (clause === undefined || ts.isNamespaceExport(clause))
        return uses([...GOAL_TABLES], 'none')
      return uses(valueNames(clause), 'none')
    }
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      const table = locals.get(statement.expression.text)
      return table === undefined ? [] : uses([table], 'none')
    }
    return []
  })
  return [...declared, ...loads]
}

/** Whether a file's goal-table use is one its allowance lets through. */
function isAllowedUse(
  use: GoalTableUse,
  file: string,
  allowedTables: ReadonlyMap<string, ReadonlyMap<string, GuardAllowance>>,
): boolean {
  if (use.allowance === 'table') return allowedTables.get(file)?.has(use.name) === true
  return use.allowance === 'namespace' && file === SCHEMA_NAMESPACE_FILE
}

/** Whether a module specifier is drizzle-orm or one of its entry points. */
function isDrizzleModule(specifier: string): boolean {
  return specifier === 'drizzle-orm' || specifier.startsWith('drizzle-orm/')
}

/** Whether a source value-imports `name` from a module `fromModule` accepts. */
function importsName(
  tree: ts.SourceFile,
  name: string,
  fromModule: (specifier: string) => boolean,
): boolean {
  return tree.statements.some((statement) => {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
    const bindings = clause?.namedBindings
    return (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      fromModule(statement.moduleSpecifier.text) &&
      clause?.isTypeOnly === false &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((element) => !element.isTypeOnly && element.name.text === name)
    )
  })
}

/**
 * The 1-based lines where the db module (`src/db/index.ts`) uses its schema namespace import other
 * than as a property of an object literal handed to drizzle-orm's own `drizzle()` (type uses
 * aside), so the namespace can be neither exported, read nor passed anywhere else.
 */
function schemaNamespaceEscapes(source: string, file: string): number[] {
  const tree = parsed(source, file)
  const locals = new Set<string>()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !namesSchema(statement.moduleSpecifier, file))
      continue
    const clause = statement.importClause
    const bindings = clause?.namedBindings
    if (clause === undefined || clause.isTypeOnly) continue
    if (clause.name !== undefined) locals.add(clause.name.text)
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) locals.add(bindings.name.text)
  }
  const ownDrizzle =
    importsName(tree, 'drizzle', isDrizzleModule) && !rebindsName(tree, 'drizzle', isDrizzleModule)
  const inDrizzleOptions = (node: ts.Identifier): boolean => {
    const property = node.parent
    const handed =
      (ts.isShorthandPropertyAssignment(property) && property.name === node) ||
      (ts.isPropertyAssignment(property) && property.initializer === node)
    const call = property.parent.parent
    return (
      ownDrizzle &&
      handed &&
      ts.isObjectLiteralExpression(property.parent) &&
      ts.isCallExpression(call) &&
      ts.isIdentifier(call.expression) &&
      call.expression.text === 'drizzle' &&
      call.arguments.includes(property.parent)
    )
  }
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      locals.has(node.text) &&
      !isNamePosition(node) &&
      !ts.isImportClause(node.parent) &&
      !ts.isNamespaceImport(node.parent) &&
      !ts.isPartOfTypeNode(node) &&
      !ts.isTypeQueryNode(node.parent) &&
      !inDrizzleOptions(node)
    )
      lines.push(lineOf(tree, node))
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return lines
}

/** The two goal tables whose SQL names are plain words, so prose can hold them. */
const WORD_GOAL_TABLES: readonly string[] = ['goals', 'measures']

/** The innermost call of a column builder chain (`text('title').notNull()` → `text('title')`). */
function builderCall(expression: ts.Expression): ts.CallExpression | undefined {
  let call = expression
  while (
    ts.isCallExpression(call) &&
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isCallExpression(call.expression.expression)
  )
    call = call.expression.expression
  return ts.isCallExpression(call) ? call : undefined
}

/** A word table's SQL column names, and how many properties its `pgTable` shape has. */
interface WordTableColumns {
  readonly columns: readonly string[]
  /** Every property of the shape, so a column whose builder names no SQL column is still counted. */
  readonly properties: number
}

/**
 * The SQL column names of `goals` and `measures`, read from a schema source's `pgTable(name, { … })`
 * calls: each column builder's string argument (`title: text('title')` → `title`).
 */
function wordTableColumns(source: string): ReadonlyMap<string, WordTableColumns> {
  const tree = ts.createSourceFile(`${SCHEMA_PATH}.ts`, source, ts.ScriptTarget.Latest)
  const columns = new Map<string, WordTableColumns>()
  const visit = (node: ts.Node): void => {
    const [table, shape] = ts.isCallExpression(node) ? node.arguments : []
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'pgTable' &&
      table !== undefined &&
      ts.isStringLiteral(table) &&
      WORD_GOAL_TABLES.includes(table.text) &&
      shape !== undefined &&
      ts.isObjectLiteralExpression(shape)
    )
      columns.set(table.text, {
        columns: shape.properties.flatMap((property) => {
          const call = ts.isPropertyAssignment(property)
            ? builderCall(property.initializer)
            : undefined
          const [name] = call?.arguments ?? []
          return name !== undefined && ts.isStringLiteral(name) ? [name.text] : []
        }),
        properties: shape.properties.length,
      })
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return columns
}

const WORD_TABLE_COLUMNS = wordTableColumns(
  readFileSync(path.join(ROOT, `${SCHEMA_PATH}.ts`), 'utf8'),
)

/**
 * A goals or measures column qualified by its table (`goals.title`, `"measures"."name"`, `goals.*`).
 * `*` is always an alternative, so no column list leaves an empty one that would match `goals.`.
 */
function goalColumnPattern(table: string, columns: readonly string[]): RegExp {
  return new RegExp(`\\b(${table})"?\\."?(?:${['\\*', ...columns].join('|')})(?![\\w$])`, 'i')
}

/**
 * Goal table names in SQL text: the three snake_case names anywhere, and `goals` or `measures`
 * after a FROM-like keyword, before a snake_case column, or qualifying one of its own columns or
 * `*` with no space around the dot (`goals.title`, `"measures"."name"`, `goals.*`). Prose ("your
 * goals", "goals. Title them", `goals.md`) passes.
 */
const RAW_GOAL_TABLE_SQL: readonly RegExp[] = [
  /\b(measure_entries|goal_targets|goal_series_links)\b/i,
  /\b(?:from|join|into|update|table)\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?(goals|measures)\b/i,
  /\b(goals|measures)"?\s*\.\s*"?[a-z]+_[a-z_]+/i,
  // A comma-list FROM (`from events e, goals`) is read by `SqlListReader`, in linear time.
  // A goals or measures column qualified by its table, with the columns read from the schema.
  ...[...WORD_TABLE_COLUMNS].map(([table, { columns }]) => goalColumnPattern(table, columns)),
]
/** A whole string that is a goal table's name, optionally quoted and `public.`-qualified. */
const WHOLE_GOAL_TABLE = /^\s*(?:"?public"?\s*\.\s*)?"?(goals|measures)"?\s*$/
/** The same in any case, for a `.raw()` argument, which Postgres folds to lower case. */
const WHOLE_GOAL_TABLE_ANY_CASE = new RegExp(WHOLE_GOAL_TABLE.source, 'i')
/**
 * Calls and `new`s whose string argument becomes a table: `sql.raw`, `sql.identifier`, drizzle-orm's
 * root `name` (the same function as `sql.identifier`), `pgTable`, `new Name`, `new StringChunk`.
 */
const TABLE_NAMING_CALLS: ReadonlySet<string> = new Set([
  'raw',
  'identifier',
  'name',
  'pgTable',
  'Name',
  'StringChunk',
])
/** Those whose text is raw SQL, which Postgres folds to lower case, and a `sql` template's own text. */
const RAW_TEXT_CALLS: ReadonlySet<string> = new Set(['raw', 'StringChunk', 'sql'])
/** Of those, the calls whose argument's first SQL token is read as a table (`sql.raw('goals g')`). */
const LEADING_TABLE_CALLS: ReadonlySet<string> = new Set(['raw', 'StringChunk'])

/** Text that could hold a goal table's name: anything else needs no SQL lexing. */
const GOAL_WORD = /goal|measure/i

/** One SQL token: a word (lower case) or a double-quoted name, punctuation, or any other character. */
interface SqlToken {
  readonly kind: 'name' | 'punct' | 'other'
  readonly text: string
  /** Whether a name was written in double quotes, so that it is never a keyword. */
  readonly quoted: boolean
}

/** A SQL text lexed one way: its tokens, and the text with each comment replaced by a space. */
interface SqlLex {
  readonly tokens: readonly SqlToken[]
  readonly stripped: string
}

/** A SQL word: a letter or `_`, then letters, digits, `_` or `$` (so `a$b$` is a name). */
const SQL_WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y
/** A dollar quote's delimiter: `$$` or `$tag$`. */
const SQL_DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y
/** An `E'…'` string's opening, whose backslashes escape. */
const SQL_ESCAPE_STRING = /[eE]'/y
const SQL_PUNCTUATION: ReadonlySet<string> = new Set(['(', ')', '[', ']', ',', ';', '.'])
const SQL_OPENERS: ReadonlySet<string> = new Set(['(', '['])
const SQL_CLOSERS: ReadonlySet<string> = new Set([')', ']'])
/** Words that join one FROM item to the next: `[natural] [inner|cross|left|right|full [outer]] join`. */
const SQL_JOIN_WORDS: ReadonlySet<string> = new Set([
  'natural',
  'inner',
  'cross',
  'left',
  'right',
  'full',
  'outer',
  'join',
])
/** Words that may lead a FROM item: `only events`, `lateral (select …)`. */
const SQL_ITEM_PREFIXES: ReadonlySet<string> = new Set(['only', 'lateral'])
/** Words after a FROM item that are never its alias, because they end the item. */
const SQL_CLAUSE_WORDS: ReadonlySet<string> = new Set([
  ...SQL_JOIN_WORDS,
  ...SQL_ITEM_PREFIXES,
  'and',
  'as',
  'except',
  'fetch',
  'for',
  'from',
  'group',
  'having',
  'intersect',
  'into',
  'limit',
  'offset',
  'on',
  'or',
  'order',
  'returning',
  'select',
  'set',
  'tablesample',
  'then',
  'union',
  'using',
  'values',
  'when',
  'where',
  'window',
  'with',
])

/**
 * The end (exclusive) of the nested block comment opening at `start`, or undefined if unclosed.
 * One scan settles, in `ends`, every comment it opens on the way (a scan from a nested `/*` reads
 * the same text the same way), so many unclosed `/*` are scanned once, not once each.
 */
function blockCommentEnd(
  text: string,
  start: number,
  ends: Map<number, number | undefined>,
): number | undefined {
  if (ends.has(start)) return ends.get(start)
  const open: number[] = []
  let index = start
  while (index < text.length) {
    if (text.startsWith('/*', index)) {
      open.push(index)
      index += 2
    } else if (text.startsWith('*/', index)) {
      ends.set(open.pop() as number, index + 2)
      index += 2
      if (open.length === 0) return index
    } else index += 1
  }
  for (const each of open) ends.set(each, undefined)
  return undefined
}

/**
 * The end (exclusive) of the run quoted by `quote` opening at `start` (a doubled quote inside it
 * is one quote; with `backslash`, a backslash escapes the next character), or undefined if unclosed.
 */
function quotedEnd(
  text: string,
  start: number,
  quote: string,
  backslash: boolean,
): number | undefined {
  let index = start + 1
  while (index < text.length) {
    if (backslash && text[index] === '\\') index += 2
    else if (text[index] !== quote) index += 1
    else if (text[index + 1] === quote) index += 2
    else return index + 1
  }
  return undefined
}

/** The end (exclusive) of the comment opening at `index`, or undefined when none opens there. */
function sqlCommentEnd(
  text: string,
  index: number,
  ends: Map<number, number | undefined>,
): number | undefined {
  if (text.startsWith('/*', index)) return blockCommentEnd(text, index, ends)
  if (!text.startsWith('--', index)) return undefined
  const newline = text.indexOf('\n', index)
  return newline === -1 ? text.length : newline
}

/** The end (exclusive) of the string, `E''` string or dollar quote opening at `index`, if any. */
function sqlStringEnd(text: string, index: number): number | undefined {
  SQL_ESCAPE_STRING.lastIndex = index
  if (SQL_ESCAPE_STRING.test(text)) return quotedEnd(text, index + 1, "'", true)
  if (text[index] === "'") return quotedEnd(text, index, "'", false)
  SQL_DOLLAR_TAG.lastIndex = index
  const tag = SQL_DOLLAR_TAG.exec(text)?.[0]
  const close = tag === undefined ? -1 : text.indexOf(tag, index + tag.length)
  return tag === undefined || close === -1 ? undefined : close + tag.length
}

/**
 * Lexes SQL text. Read `quoteAware`, as Postgres does: `--` and nested block comments are skipped,
 * and `'…'`, `E'…'`, `$tag$…$tag$` strings and `"…"` names are read whole (an unclosed one is an
 * ordinary character). Read quote-blind, every quote is dropped and comments are found past them,
 * so text that is a piece of a longer string, or that holds a quote inside a string, is still read.
 */
function lexSql(text: string, quoteAware: boolean): SqlLex {
  const tokens: SqlToken[] = []
  const kept: string[] = []
  const commentEnds = new Map<number, number | undefined>()
  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)
    const commentEnd = sqlCommentEnd(text, index, commentEnds)
    const stringEnd = quoteAware ? sqlStringEnd(text, index) : undefined
    const nameEnd = quoteAware && char === '"' ? quotedEnd(text, index, '"', false) : undefined
    SQL_WORD.lastIndex = index
    const word = SQL_WORD.exec(text)?.[0]
    let end = index + 1
    if (commentEnd !== undefined) {
      kept.push(' ')
      index = commentEnd
      continue
    }
    if (stringEnd !== undefined) {
      tokens.push({ kind: 'other', text: text.slice(index, stringEnd), quoted: false })
      end = stringEnd
    } else if (nameEnd !== undefined) {
      const name = text.slice(index + 1, nameEnd - 1).replace(/""/g, '"')
      tokens.push({ kind: 'name', text: name, quoted: true })
      end = nameEnd
    } else if (word !== undefined) {
      tokens.push({ kind: 'name', text: word.toLowerCase(), quoted: false })
      end = index + word.length
    } else if (SQL_PUNCTUATION.has(char)) tokens.push({ kind: 'punct', text: char, quoted: false })
    else if (!/\s/.test(char) && (quoteAware || (char !== "'" && char !== '"')))
      tokens.push({ kind: 'other', text: char, quoted: false })
    kept.push(text.slice(index, end))
    index = end
  }
  return { tokens, stripped: kept.join('') }
}

const SQL_LEX_CACHE = new Map<string, readonly SqlLex[]>()
/** A text lexed both ways, quote-aware and quote-blind; empty for text naming no goal word. */
function sqlLexes(text: string): readonly SqlLex[] {
  if (!GOAL_WORD.test(text)) return []
  let lexes = SQL_LEX_CACHE.get(text)
  if (lexes === undefined) {
    lexes = [lexSql(text, true), lexSql(text, false)]
    SQL_LEX_CACHE.set(text, lexes)
  }
  return lexes
}

/** A FROM item read from a token: the goal table it names, if any, and the token after it. */
interface SqlItem {
  readonly goal: string | undefined
  readonly next: number
}

/** Reads FROM-like lists in lexed SQL for a goal table named as an item. */
class SqlListReader {
  constructor(private readonly tokens: readonly SqlToken[]) {}

  /** A goal table named as an item of a FROM list, or of a USING list after DELETE or MERGE. */
  listedGoal(): string | undefined {
    for (let at = 0; at < this.tokens.length; at += 1) {
      const goal = this.isWord(at, 'from')
        ? this.listGoal(at + 1)
        : (this.isWord(at, 'delete') && this.isWord(at + 1, 'from')) ||
            (this.isWord(at, 'merge') && this.isWord(at + 1, 'into'))
          ? this.usingGoal(at + 2)
          : undefined
      if (goal !== undefined) return goal
    }
    return undefined
  }

  /** The goal table the first item names (`goals g`, `only "public"."goals"`), if any. */
  leadingGoal(): string | undefined {
    return this.item(0)?.goal
  }

  private isWord(at: number, word: string): boolean {
    const token = this.tokens[at]
    return token?.kind === 'name' && !token.quoted && token.text === word
  }

  private isWordIn(at: number, words: ReadonlySet<string>): boolean {
    const token = this.tokens[at]
    return token?.kind === 'name' && !token.quoted && words.has(token.text)
  }

  private isPunct(at: number, set: ReadonlySet<string>): boolean {
    const token = this.tokens[at]
    return token?.kind === 'punct' && set.has(token.text)
  }

  private isText(at: number, text: string): boolean {
    return this.tokens[at]?.text === text && this.tokens[at]?.quoted === false
  }

  /** Per token: past an opener's group (the end when it never closes); computed once. */
  private groupEnds: readonly number[] | undefined
  /** Per token: `conditionEnd` from it; computed once, right to left. */
  private conditionEnds: readonly number[] | undefined
  /** `listGoal` results by a token an item was expected at: every walk from there agrees. */
  private readonly lists = new Map<number, string | undefined>()

  /** The token past the bracket group opening at `at`, or the end when it never closes. */
  private pastGroup(at: number): number {
    if (this.groupEnds === undefined) {
      const ends = this.tokens.map(() => this.tokens.length)
      const open: number[] = []
      this.tokens.forEach((_, index) => {
        if (this.isPunct(index, SQL_OPENERS)) open.push(index)
        else if (this.isPunct(index, SQL_CLOSERS) && open.length > 0)
          ends[open.pop() as number] = index + 1
      })
      this.groupEnds = ends
    }
    return this.groupEnds[at] ?? this.tokens.length
  }

  /** The first token at bracket depth 0 that is a `,` or `;` or closes an outer group, from `at`. */
  private conditionEnd(at: number): number {
    if (this.conditionEnds === undefined) {
      const size = this.tokens.length
      const ends = Array.from({ length: size + 1 }, () => size)
      for (let index = size - 1; index >= 0; index -= 1)
        ends[index] =
          this.isPunct(index, SQL_CLOSERS) || this.isText(index, ',') || this.isText(index, ';')
            ? index
            : this.isPunct(index, SQL_OPENERS)
              ? (ends[this.pastGroup(index)] as number)
              : (ends[index + 1] as number)
      this.conditionEnds = ends
    }
    return this.conditionEnds[at] ?? this.tokens.length
  }

  /** A name (qualified, with ONLY's `*` or a function's arguments) or a (subquery) at `start`. */
  private item(start: number): SqlItem | undefined {
    let at = start
    while (this.isWordIn(at, SQL_ITEM_PREFIXES)) at += 1
    if (this.isText(at, '(')) return { goal: undefined, next: this.pastGroup(at) }
    const first = this.tokens[at]
    if (first?.kind !== 'name') return undefined
    let name = first.text.toLowerCase()
    at += 1
    while (this.isText(at, '.') && this.tokens[at + 1]?.kind === 'name') {
      name = this.tokens[at + 1]?.text.toLowerCase() ?? name
      at += 2
    }
    if (this.isText(at, '*')) at += 1
    if (this.isText(at, '(')) at = this.pastGroup(at)
    return { goal: WORD_GOAL_TABLES.includes(name) ? name : undefined, next: at }
  }

  /** The token past an item's optional alias (`AS x`, or a non-clause word) and column list. */
  private pastAlias(start: number): number {
    let at = start
    const named = this.isWord(at, 'as')
    if (named) at += 1
    const token = this.tokens[at]
    if (token?.kind === 'name' && (named || token.quoted || !SQL_CLAUSE_WORDS.has(token.text)))
      at += 1
    return this.isText(at, '(') ? this.pastGroup(at) : at
  }

  /**
   * Walks a FROM list from `start`: each item, then any joins (`[natural] [inner|cross|left|right|
   * full [outer]] join <item> [on <condition> | using (…)]`), then after a depth-0 comma the next.
   * An item may carry `with ordinality` and `tablesample <method> (…) [repeatable (…)]`.
   */
  private listGoal(start: number): string | undefined {
    const expected: number[] = []
    const goal = this.walkList(start, expected)
    for (const at of expected) this.lists.set(at, goal)
    return goal
  }

  /** `listGoal`'s walk, noting each token it expected an item at, and stopping at a known one. */
  private walkList(start: number, expected: number[]): string | undefined {
    let at = start
    let expectItem = true
    while (at < this.tokens.length) {
      if (expectItem) {
        if (this.lists.has(at)) return this.lists.get(at)
        expected.push(at)
        const read = this.item(at)
        if (read?.goal !== undefined || read === undefined) return read?.goal
        at = this.pastAlias(read.next)
        expectItem = false
      } else if (this.isText(at, ',')) {
        at += 1
        expectItem = true
      } else if (this.isWordIn(at, SQL_JOIN_WORDS)) {
        while (this.isWordIn(at, SQL_JOIN_WORDS) && !this.isWord(at, 'join')) at += 1
        if (!this.isWord(at, 'join')) return undefined
        at += 1
        expectItem = true
      } else if (this.isWord(at, 'on')) {
        at = this.conditionEnd(at + 1)
        if (!this.isText(at, ',')) return undefined
      } else if (this.isWord(at, 'using') && this.isText(at + 1, '(')) at = this.pastGroup(at + 1)
      else if (this.isWord(at, 'with') && this.isWord(at + 1, 'ordinality'))
        at = this.pastAlias(at + 2)
      else if (this.isWord(at, 'tablesample') && this.isText(at + 2, '(')) {
        at = this.pastGroup(at + 2)
        if (this.isWord(at, 'repeatable') && this.isText(at + 1, '(')) at = this.pastGroup(at + 1)
      } else return undefined
    }
    return undefined
  }

  /** After `delete from` or `merge into`: the target item, then the list a USING starts. */
  private usingGoal(start: number): string | undefined {
    const target = this.item(start)
    if (target === undefined || target.goal !== undefined) return target?.goal
    const at = this.pastAlias(target.next)
    return this.isWord(at, 'using') ? this.listGoal(at + 1) : undefined
  }
}

/**
 * The goal table a SQL text names, read as written and with its comments stripped (quote-aware
 * and quote-blind; the union never weakens a pattern), then as an item of a FROM or USING list.
 */
function goalTableInSql(text: string): string | undefined {
  const lexes = sqlLexes(text)
  for (const each of [text, ...lexes.map((lex) => lex.stripped)])
    for (const pattern of RAW_GOAL_TABLE_SQL) {
      const name = pattern.exec(each)?.[1]
      if (name !== undefined) return name
    }
  for (const lex of lexes) {
    const name = new SqlListReader(lex.tokens).listedGoal()
    if (name !== undefined) return name
  }
  return undefined
}

/** The goal table a raw SQL text names as its first token, past comments (`goals g`, `only goals`). */
function leadingGoalTable(text: string): string | undefined {
  return sqlLexes(text)
    .map((lex) => new SqlListReader(lex.tokens).leadingGoal())
    .find((name) => name !== undefined)
}

/** A goal word written as a heading ("Goals"): UI text, never read as a bare table name. */
const HEADING_WORD = /^\s*(?:Goals|Measures)\s*$/

/** Operators whose result can be either operand: `t ?? 'goals'`. */
const LOGICAL_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
])

/** Operators that store their right operand: `t = 'goals'`, `t ??= 'goals'`. */
const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
])

/** Calls whose argument drizzle reads as SQL or a table: the naming calls, `.from()`, joins, `.execute()`. */
const SQL_SINK_CALLS: ReadonlySet<string> = new Set([
  ...TABLE_NAMING_CALLS,
  'from',
  'leftJoin',
  'rightJoin',
  'innerJoin',
  'fullJoin',
  'crossJoin',
  'leftJoinLateral',
  'innerJoinLateral',
  'crossJoinLateral',
  'execute',
])
/** Receivers whose every call is a SQL sink: drizzle's `sql`, and a db or transaction by name. */
const SQL_SINK_ROOTS: ReadonlySet<string> = new Set(['sql', 'db', 'tx'])

/** The identifier a callee chain starts from (`sql` of `sql.raw`, `db` of `db.select().from`). */
function calleeRoot(callee: ts.Expression): ts.Identifier | undefined {
  let root = unwrapExpression(callee)
  while (
    ts.isPropertyAccessExpression(root) ||
    ts.isElementAccessExpression(root) ||
    ts.isCallExpression(root) ||
    ts.isTaggedTemplateExpression(root)
  )
    root = unwrapExpression(ts.isTaggedTemplateExpression(root) ? root.tag : root.expression)
  return ts.isIdentifier(root) ? root : undefined
}

/** A function with a body: a declaration, method, accessor, constructor, arrow or function expression. */
function isRunnable(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isConstructorDeclaration(node) ||
    isInlineFunction(node)
  )
}

/** Whether a node is an arrow or function expression, an inline function. */
function isInlineFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
}

/** The outermost node that only wraps `node` in parentheses or casts (`(f as F)` of `f`). */
function pastCasts(node: ts.Node): ts.Node {
  let at = node
  while (isCastWrapper(at.parent)) at = at.parent
  return at
}

/** The function a node sits in, if any. */
function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  let at = node.parent
  while (at !== undefined && !isRunnable(at)) at = at.parent
  return at
}

/**
 * The name a function is called by in its file: a declaration's, method's or accessor's own name,
 * or the variable, property or class field an inline function initializes; else undefined.
 */
function functionName(fn: ts.FunctionLikeDeclaration): string | undefined {
  if (!isInlineFunction(fn)) return fn.name === undefined ? undefined : keyText(fn.name)
  const holder = pastCasts(fn).parent
  return ts.isVariableDeclaration(holder) ||
    ts.isPropertyAssignment(holder) ||
    ts.isPropertyDeclaration(holder)
    ? keyText(holder.name)
    : undefined
}

/** Whether a function has exactly one `return` of its own (nested functions' returns aside). */
function soleReturn(fn: ts.FunctionLikeDeclaration): boolean {
  let count = 0
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node)) count += 1
    if (!isRunnable(node)) ts.forEachChild(node, visit)
  }
  if (fn.body !== undefined) ts.forEachChild(fn.body, visit)
  return count === 1
}

/** Whether a template has any literal text around its values (`${n} goals`, not `${t}`). */
function hasText(template: ts.TemplateExpression): boolean {
  return (
    template.head.text !== '' || template.templateSpans.some((span) => span.literal.text !== '')
  )
}

/** Whether an expression is literal text: a non-empty string, or a template with text in it. */
function isText(expression: ts.Expression): boolean {
  const bare = unwrapExpression(expression)
  return ts.isTemplateExpression(bare)
    ? hasText(bare)
    : ts.isStringLiteralLike(bare) && bare.text !== ''
}

/**
 * Globals whose own `from` builds an array or a buffer, never a query: `Array.from('goals')` is no
 * `.from()` sink while the file neither declares nor assigns the name (#731).
 */
const BUILTIN_FROM_RECEIVERS: ReadonlySet<string> = new Set([
  'Array',
  'Buffer',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
])

/** Globals that turn text into code, so no file spelling one can have its values judged. */
const CODE_FROM_TEXT: ReadonlySet<string> = new Set(['eval', 'Function'])

/**
 * Loaders that reach a module or script out of the scan's sight (`__non_webpack_require__('pg')`,
 * `process.getBuiltinModule('vm')`, `importScripts(url)`), so no file spelling one, as a name, a
 * member or a string, can have its values judged (#731 review 4).
 */
const CODE_LOADERS: ReadonlySet<string> = new Set([
  '__non_webpack_require__',
  '__webpack_require__',
  '__webpack_modules__',
  'importScripts',
  'getBuiltinModule',
  'createRequire',
  'mainModule',
  '_load',
])

/** Node's builtin modules by bare name (`vm`, `fs/promises`): none is a plain package. */
const NODE_BUILTINS: ReadonlySet<string> = new Set(
  builtinModules.map((name) => name.replace(/^node:/, '')),
)

/** Builtin modules that run text or another program as code: a file loading one is unjudgeable. */
const CODE_RUNNING_BUILTINS: ReadonlySet<string> = new Set([
  'vm',
  'repl',
  'inspector',
  'module',
  'worker_threads',
  'child_process',
  'cluster',
  'wasi',
])

/** A specifier's builtin module name, past `node:` and to its first segment (`fs` of `node:fs/promises`). */
function builtinName(specifier: string): string | undefined {
  const bare = specifier.replace(/^node:/, '')
  const name = bare.split('/')[0] as string
  return NODE_BUILTINS.has(bare) || NODE_BUILTINS.has(name) ? name : undefined
}

/**
 * The ES and DOM globals a judged value may read as they are, when the file leaves them in place:
 * a name the file never declares outside this list (`process`, `__pool`, a factory another module
 * sets, a loader) is judged as unknown, so a value read from it is not judged (#731 review 4).
 */
const KEPT_GLOBALS: ReadonlySet<string> = new Set([
  ...BUILTIN_FROM_RECEIVERS,
  'Object',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'JSON',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'AggregateError',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Promise',
  'Intl',
  'ArrayBuffer',
  'DataView',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  'NaN',
  'Infinity',
  'structuredClone',
  'queueMicrotask',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'console',
  'TextEncoder',
  'TextDecoder',
  'URL',
  'URLSearchParams',
  'AbortController',
  'AbortSignal',
  'Headers',
  'Request',
  'Response',
  'FormData',
  'Blob',
  'File',
  'fetch',
  'crypto',
  'performance',
  'atob',
  'btoa',
  'Event',
  'CustomEvent',
  'EventTarget',
  'document',
  'navigator',
  'location',
  'history',
  'localStorage',
  'sessionStorage',
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IntersectionObserver',
  'ResizeObserver',
  'MutationObserver',
])

/** Timers that run a string handed to them as code (`setTimeout('db = sql')`). */
const TEXT_TIMERS: ReadonlySet<string> = new Set([
  'setTimeout',
  'setInterval',
  'setImmediate',
  'execScript',
])

/** Globals no code can change (`undefined`), so handing one on hands on nothing shared. */
const FIXED_GLOBALS: ReadonlySet<string> = new Set(['undefined', 'NaN', 'Infinity'])

/** Names of the global object, through which any global can be read or set by any key. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set([
  'globalThis',
  'window',
  'self',
  'global',
  'frames',
  'parent',
  'top',
])

/** Calls that write members onto their first argument (`Object.assign`, `Reflect.set`). */
const MEMBER_WRITERS: ReadonlySet<string> = new Set([
  'assign',
  'defineProperty',
  'defineProperties',
  'setPrototypeOf',
  'set',
])

/** Calls that write a member onto their receiver (`Object.prototype.__defineGetter__`). */
const RECEIVER_WRITERS: ReadonlySet<string> = new Set(['__defineGetter__', '__defineSetter__'])

/** A package specifier: an optional scope, a name, an optional entry point; no path or scheme. */
const PACKAGE_SPECIFIER = /^(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w./-]+)?$/

/** Package names that mark a database client, whose exports the scan cannot judge (`pg-pool`). */
const DATABASE_PACKAGE =
  /(?:^|[^a-z])(?:pgp?|db|database|neon\w*|knex|slonik|sequelize|typeorm|tedious|oracledb|supabase|planetscale)(?:$|[^a-z])|sql|postgres|mongo|drizzle|prisma|kysely/

/** The key prefix of a name no declaration in its file binds: a global, or a name never declared. */
const FREE_BINDING = 'free:'

/** What a name resolves to: its declaration's symbol, or `free:<name>` when the file binds none. */
type Binding = ts.Symbol | string

/**
 * What a judged binding's value is read from: the bindings named, and whether a SQL module is
 * loaded, or a member spelled like a sink (`o.execute`, `ctx.db`) or, outside a nested function, a
 * computed one is read.
 */
interface Judgement {
  readonly reads: readonly Binding[]
  readonly readsSink: boolean
}

/**
 * A type checker over one parsed file alone (no lib, no import followed), used only to resolve
 * each name to the declaration binding it by the language's own scoping: blocks, functions, `var`
 * hoisting, parameters, catch clauses and imports (#731).
 */
function fileChecker(tree: ts.SourceFile): ts.TypeChecker {
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true, types: [] }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = (name) => (name === tree.fileName ? tree : undefined)
  const program = ts.createProgram([tree.fileName], options, host)
  // A program without the file would resolve no name at all, so every binding would read as free.
  if (program.getSourceFile(tree.fileName) === undefined)
    throw new Error(`the binder's program leaves out ${tree.fileName}`)
  return program.getTypeChecker()
}

/** SQL drivers whose exports run whatever text they are handed, as `@/db` and drizzle do (#731). */
const SQL_DRIVER_MODULES: readonly string[] = [
  '@neondatabase/serverless',
  'pg',
  'postgres',
  '@vercel/postgres',
]

/** Whether a module specifier is a SQL driver or one of its entry points. */
function isSqlDriverModule(specifier: string): boolean {
  return SQL_DRIVER_MODULES.some(
    (driver) => specifier === driver || specifier.startsWith(`${driver}/`),
  )
}

/**
 * Whether a declaration is ambient (`declare const sql`, or inside `declare global` or a declared
 * module): its value is set out of the file's sight.
 */
function isAmbient(declaration: ts.Node): boolean {
  for (let node: ts.Node | undefined = declaration; node !== undefined; node = node.parent)
    if (
      (node.flags & ts.NodeFlags.Ambient) !== 0 ||
      (ts.canHaveModifiers(node) &&
        ts
          .getModifiers(node)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true)
    )
      return true
  return false
}

/** Whether a node carries `export` or `default`. */
function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    ts
      .getModifiers(node)
      ?.some(
        (modifier) =>
          modifier.kind === ts.SyntaxKind.ExportKeyword ||
          modifier.kind === ts.SyntaxKind.DefaultKeyword,
      ) === true
  )
}

/** Whether a declaration is an import, whose value comes from a module the scan does not follow. */
function isImportDeclaration(declaration: ts.Node): boolean {
  return (
    ts.isImportSpecifier(declaration) ||
    ts.isImportClause(declaration) ||
    ts.isNamespaceImport(declaration) ||
    ts.isImportEqualsDeclaration(declaration)
  )
}

/**
 * Whether a `this` is a new instance of a class: in its constructor or an instance field's
 * initializer, through arrows only. Any other `this` (a method's, a function's) is whatever a
 * caller hands in (`m.call(Object.prototype)`).
 */
function buildsThis(node: ts.Node): boolean {
  for (let at = node.parent; ; at = at.parent) {
    if (ts.isArrowFunction(at)) continue
    if (ts.isConstructorDeclaration(at)) return true
    if (ts.isPropertyDeclaration(at))
      return (ts.getCombinedModifierFlags(at) & ts.ModifierFlags.Static) === 0
    if (
      ts.isFunctionLike(at) ||
      ts.isClassStaticBlockDeclaration(at) ||
      ts.isComputedPropertyName(at) ||
      ts.isSourceFile(at)
    )
      return false
  }
}

/** The module an import takes its value from, when it names one literally. */
function importedModule(declaration: ts.Node): string | undefined {
  const statement = ts.isImportEqualsDeclaration(declaration)
    ? declaration
    : ts.findAncestor(declaration, ts.isImportDeclaration)
  const reference =
    statement === undefined
      ? undefined
      : ts.isImportDeclaration(statement)
        ? statement.moduleSpecifier
        : ts.isExternalModuleReference(statement.moduleReference)
          ? statement.moduleReference.expression
          : undefined
  return reference !== undefined && ts.isStringLiteral(reference) ? reference.text : undefined
}

/** The outermost member access a name is read through (`o.a.b` for the `o` in it), or the name. */
function chainTop(name: ts.Node): ts.Node {
  let at = pastCasts(name)
  while (
    (ts.isPropertyAccessExpression(at.parent) || ts.isElementAccessExpression(at.parent)) &&
    at.parent.expression === at
  )
    at = pastCasts(at.parent)
  return at
}

/** The call or `new` a node is the callee of, if any. */
function calledBy(callee: ts.Node): ts.CallExpression | ts.NewExpression | undefined {
  const parent = callee.parent
  return (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === callee
    ? parent
    : undefined
}

/** Whether a node lies inside another (or is it). */
function isWithin(node: ts.Node, root: ts.Node): boolean {
  return node.pos >= root.pos && node.end <= root.end
}

/** The identifiers a binding name declares (`t`, or each name in `[a, { b }]`). */
function boundIdentifiers(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name]
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : boundIdentifiers(element.name),
  )
}

/**
 * The node a declaration's value comes from when the scan can judge it: a variable's whole
 * declaration, or a local function, class, enum or namespace. A parameter, an import, a
 * destructured name (`const { tx } = deps`), a catch clause, a for-in or for-of variable or an
 * ambient declaration (`declare const sql`) holds a value from elsewhere, so it has none.
 */
function judgedDeclaration(declaration: ts.Node): ts.Node | undefined {
  if (isAmbient(declaration)) return undefined
  if (ts.isVariableDeclaration(declaration)) {
    const list = declaration.parent
    const loop = list.parent
    return ts.isCatchClause(list) ||
      ((ts.isForOfStatement(loop) || ts.isForInStatement(loop)) && loop.initializer === list)
      ? undefined
      : declaration
  }
  return ts.isFunctionDeclaration(declaration) ||
    ts.isFunctionExpression(declaration) ||
    ts.isClassDeclaration(declaration) ||
    ts.isClassExpression(declaration) ||
    ts.isEnumDeclaration(declaration) ||
    ts.isModuleDeclaration(declaration)
    ? declaration
    : undefined
}

/** Whether a declaration declares a type only, so no value a name holds comes from it. */
function isTypeDeclaration(declaration: ts.Node): boolean {
  return (
    ts.isInterfaceDeclaration(declaration) ||
    ts.isTypeAliasDeclaration(declaration) ||
    ts.isTypeParameterDeclaration(declaration)
  )
}

/**
 * The identifier a function is bound to in its scope: a declaration's own name, or the variable
 * an inline function initializes; else undefined (a method, a property, an argument).
 */
function functionHolder(fn: ts.FunctionLikeDeclaration): ts.Identifier | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name
  const holder = isInlineFunction(fn) ? pastCasts(fn).parent : undefined
  return holder !== undefined && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)
    ? holder.name
    : undefined
}

/**
 * Whether a string flows on into SQL, as a predicate over a file's literals. Past casts, `?:`
 * branches, `??`/`||`/`&&`, `+`, an untagged template and a method call on it (`t.trim()`, a
 * derived value from there), a value flows when it is: a `sql` template value; a `new` argument;
 * a tagged template's text handed on (``String.raw`goals` ``); an argument of a SQL sink (a
 * `SQL_SINK_CALLS` name, a call off `sql`, `db`, `tx`, a name imported or loaded from drizzle-orm,
 * `@/db` or a SQL driver, or a local alias or destructure of any of those, or a local function, method or
 * inline function one of whose parameters flows); an argument of a call handed such an inline
 * function or local function (a callback); an argument of any other call whose own result flows;
 * held by a binding, default or assignment target that is used where a value flows; or returned
 * (or an arrow body) from a function a call of which, in the file, flows (through its binding,
 * as a member call `o.t()` by name, called in place, or handed to a call).
 * The string itself (a name holding it, or a function returning it, but not a call's other result
 * nor the string set in other text, as in `Your ${'goals'}` or `n + ' goals'`) also flows as an
 * export, a class field, an enum member or a member or element assignment (`ref.current = 'goals'`;
 * it fails closed, as no member name is followed). Array elements, object values, JSX, comparisons, case
 * labels, element keys and types are not flows.
 *
 * Names resolve through their declarations by the language's own scoping (#731), so a shadowed
 * name, a parameter or a `var` is its own binding. A binding named like a sink (`sql`, `db`, `tx`
 * as a receiver, a `SQL_SINK_CALLS` name called directly, `execute(…)`) is one unless the scan
 * can judge it: a local, unexported, non-ambient variable, function, class, enum or namespace,
 * used only as called, called off or written, all that can put a value in which (as `judge`
 * follows it, through the locals it reads) reads no sink, no member spelled like one and no
 * computed member outside a nested function. A parameter, an import, a destructured name, a catch
 * or loop variable, an ambient or exported one, a name the file never declares, one a
 * destructuring assignment writes, one handed on, and one whose value reads a parameter,
 * destructure, catch or loop variable from outside what is read, `this`, `super`, `arguments`,
 * `yield`, `new.target` or `import.meta`, loads any module but a plain package inline, reads a
 * `require` member, the global object (`window`, `self`), or a global or import the file does not
 * leave in place (`keptInPlace`: called directly or one member deep, or the right of
 * `instanceof`) or that is imported from anything but a plain package every import of which is
 * left in place, stay sinks; so does every one in a file whose values may change out of sight
 * (`unjudgeable`: a member written onto a value it does not own, a prototype read off one, a
 * member writer taken uncalled, `eval` or `Function` in any spelling, a timer handed text, the
 * global object reached by a built key). What a call through a kept global or import is handed
 * is read too. A call by name reaches only the function its binding provably holds; else every
 * function so named. Member names (`o.t()`, `.from()`) still match by name, as no receiver is
 * typed, but for `from` off a builtin the file leaves in place (`Array.from`) and can judge.
 */
function bareFlows(tree: ts.SourceFile, file: string): (literal: ts.Node) => boolean {
  const checker = fileChecker(tree)
  /** Each binding's name as the file spells it, and the bindings by that name. */
  const spelled = new Map<Binding, string>()
  const byName = new Map<string, Binding[]>()
  const bindingOf = (name: ts.Identifier): Binding => {
    const parent = name.parent
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : ts.isExportSpecifier(parent)
        ? checker.getExportSpecifierLocalTargetSymbol(parent)
        : checker.getSymbolAtLocation(name)
    const binding =
      symbol === undefined ? `${FREE_BINDING}${name.text}` : checker.getExportSymbolOfSymbol(symbol)
    if (!spelled.has(binding)) {
      spelled.set(binding, name.text)
      add(byName, name.text, [binding])
    }
    return binding
  }
  const nameOf = (binding: Binding): string => spelled.get(binding) ?? ''
  const refs = new Map<Binding, ts.Identifier[]>()
  /** Member reads by name (`o.t`, `o['t']`), for a method or getter used off a receiver. */
  const members = new Map<string, ts.Node[]>()
  /** Each binding's writes past its declaration: the value set, or null for one not modelled. */
  const writes = new Map<Binding, (ts.Expression | null)[]>()
  const exported = new Set<Binding>()
  /** Functions by the binding holding them (`function t`, `const t = () =>`). */
  const functionsByBinding = new Map<Binding, ts.FunctionLikeDeclaration[]>()
  /** Functions by the name they are called by, as a member (`o.t()`) or through any binding. */
  const functionsByName = new Map<string, ts.FunctionLikeDeclaration[]>()
  const sinks = new Set<Binding>()
  /** Bindings set to a member chain or destructure of another binding (`const r = sql.raw`). */
  const aliases: { readonly targets: readonly Binding[]; readonly root: Binding }[] = []
  function add<K, T>(map: Map<K, T[]>, key: K, items: readonly T[]): void {
    const list = map.get(key)
    if (list === undefined) map.set(key, [...items])
    else list.push(...items)
  }
  const fromSqlModule = (specifier: string): boolean =>
    isDrizzleModule(specifier) ||
    isSqlDriverModule(specifier) ||
    (isRepoSpecifier(specifier) && resolveSpecifier(specifier, file).startsWith(DB_PATH))
  /**
   * Whether a module is a package the scan reads as it is: not a repo file (another module, or
   * this one), a SQL module, a Node builtin (`vm`, with or without `node:`), nor a package named
   * like a database client (`pg-pool`).
   */
  const isPlainPackage = (specifier: string | undefined): boolean =>
    specifier !== undefined &&
    PACKAGE_SPECIFIER.test(specifier) &&
    builtinName(specifier) === undefined &&
    !isRepoSpecifier(specifier) &&
    !fromSqlModule(specifier) &&
    !DATABASE_PACKAGE.test(specifier.toLowerCase())
  /** The module a `require()` or `import()` loads, by its literal argument. */
  const loadedModule = (node: ts.Node): string | undefined => {
    const [argument] = ts.isCallExpression(node) && isLoadCall(node) ? node.arguments : []
    const bare = argument === undefined ? undefined : unwrapExpression(argument)
    return bare !== undefined && ts.isStringLiteralLike(bare) ? bare.text : undefined
  }
  /** A `require()` or `import()` of a SQL module, by its literal argument. */
  const loadsSqlModule = (node: ts.Node): node is ts.CallExpression => {
    const loaded = loadedModule(node)
    return loaded !== undefined && fromSqlModule(loaded)
  }
  /** How often each word is spelled as a name (not a type) or a string, anywhere in the file. */
  const spellings = new Map<string, number>()
  /**
   * What the file writes members onto: the object of a member write, what it hands a call that
   * writes members (`Object.assign(o, …)`), or whatever it reads a prototype of, since that
   * prototype can then be handed to any writer.
   */
  const memberWrites: ts.Expression[] = []
  /** Whether a member writer is taken without a direct call (`Object.assign.call`, an alias). */
  let writerTaken = false
  /** What each timer call is handed to run: a function, or text it runs as code. */
  const timed: ts.Expression[] = []
  /** How often each timer is called directly, by name (`setTimeout(…)`, `window.setTimeout(…)`). */
  const timerCalls = new Map<string, number>()
  /** The calls of a member named `set`, which writes members onto its first argument only off `Reflect`. */
  const setCalls: ts.CallExpression[] = []
  /** Whether the file loads a builtin module that runs text or another program as code. */
  let loadsCodeRunner = false
  /**
   * How a use writes what it names (a binding, or a member chain `o.e`): the value set, null for
   * a write not modelled, or none.
   */
  const writeOf = (name: ts.Node): ts.Expression | null | undefined => {
    const at = pastCasts(name)
    const parent = at.parent
    if (ts.isShorthandPropertyAssignment(parent))
      return isDestructuringTarget(parent.parent) ? null : undefined
    if (
      ts.isBinaryExpression(parent) &&
      parent.left === at &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      return ASSIGNMENT_OPERATORS.has(parent.operatorToken.kind) && !isDestructuringTarget(parent)
        ? parent.right
        : null
    if (isDestructuringTarget(at)) return null
    return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken ||
        parent.operator === ts.SyntaxKind.MinusMinusToken)
      ? null
      : undefined
  }
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !declaresName(node) && !ts.isPartOfTypeNode(node)) {
      const binding = bindingOf(node)
      add(refs, binding, [node])
      const written = writeOf(node)
      if (written !== undefined) add(writes, binding, [written])
    }
    const member = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node)
        ? literalKey(node.argumentExpression)
        : undefined
    if (member !== undefined) add(members, member, [node])
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const at = pastCasts(node)
      if (writeOf(node) !== undefined) memberWrites.push(node.expression)
      if (member !== undefined && RECEIVER_WRITERS.has(member) && calledBy(at) !== undefined)
        memberWrites.push(node.expression)
      if (
        member !== undefined &&
        (MEMBER_WRITERS.has(member) || RECEIVER_WRITERS.has(member)) &&
        calledBy(at) === undefined &&
        writeOf(node) === undefined
      )
        writerTaken = true
      if (member === 'prototype') memberWrites.push(node.expression)
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(unwrapExpression(node.expression))
      const [first] = node.arguments
      if (name === 'set' && first !== undefined) setCalls.push(node)
      else if (name !== undefined && first !== undefined && MEMBER_WRITERS.has(name))
        memberWrites.push(first)
      if (name !== undefined && first !== undefined && TEXT_TIMERS.has(name)) timed.push(first)
      if (name !== undefined && TEXT_TIMERS.has(name))
        timerCalls.set(name, (timerCalls.get(name) ?? 0) + 1)
    }
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isExternalModuleReference(node)
          ? node.expression
          : undefined
    const loaded =
      specifier !== undefined && ts.isStringLiteralLike(specifier)
        ? specifier.text
        : loadedModule(node)
    if (loaded !== undefined && CODE_RUNNING_BUILTINS.has(builtinName(loaded) ?? ''))
      loadsCodeRunner = true
    if ((ts.isIdentifier(node) && !ts.isPartOfTypeNode(node)) || ts.isStringLiteralLike(node))
      spellings.set(node.text, (spellings.get(node.text) ?? 0) + 1)
    if (ts.isVariableStatement(node) && hasExportModifier(node))
      for (const each of node.declarationList.declarations)
        for (const name of boundIdentifiers(each.name)) exported.add(bindingOf(name))
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      hasExportModifier(node)
    )
      exported.add(bindingOf(node.name))
    if (isRunnable(node)) {
      const named = functionName(node)
      if (named !== undefined) add(functionsByName, named, [node])
      const holder = functionHolder(node)
      if (holder !== undefined) add(functionsByBinding, bindingOf(holder), [node])
    }
    const target = ts.isVariableDeclaration(node)
      ? node.name
      : isAssignment(node)
        ? unwrapExpression(node.left)
        : undefined
    const value = ts.isVariableDeclaration(node)
      ? node.initializer
      : isAssignment(node)
        ? node.right
        : undefined
    const root = value === undefined ? undefined : calleeRoot(value)
    if (
      root !== undefined &&
      target !== undefined &&
      (ts.isIdentifier(target) ||
        ts.isObjectBindingPattern(target) ||
        ts.isArrayBindingPattern(target))
    )
      aliases.push({ targets: boundIdentifiers(target).map(bindingOf), root: bindingOf(root) })
    const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      fromSqlModule(node.moduleSpecifier.text) &&
      clause !== undefined &&
      !clause.isTypeOnly
    ) {
      if (clause.name !== undefined) sinks.add(bindingOf(clause.name))
      const bindings = clause.namedBindings
      if (bindings !== undefined && ts.isNamespaceImport(bindings))
        sinks.add(bindingOf(bindings.name))
      else if (bindings !== undefined)
        for (const element of bindings.elements) sinks.add(bindingOf(element.name))
    }
    const landing = loadsSqlModule(node) ? loadValue(node).wrapped : undefined
    if (landing !== undefined && ts.isVariableDeclaration(landing.parent))
      for (const name of boundIdentifiers(landing.parent.name)) sinks.add(bindingOf(name))
    ts.forEachChild(node, collect)
  }
  collect(tree)
  /** Whether a value is made fresh where it stands: a literal, object, array, function or class. */
  const isFresh = (value: ts.Expression): boolean => {
    const bare = unwrapExpression(value)
    return (
      ts.isObjectLiteralExpression(bare) ||
      ts.isArrayLiteralExpression(bare) ||
      isInlineFunction(bare) ||
      ts.isClassExpression(bare) ||
      ts.isLiteralExpression(bare) ||
      ts.isTemplateExpression(bare) ||
      bare.kind === ts.SyntaxKind.TrueKeyword ||
      bare.kind === ts.SyntaxKind.FalseKeyword ||
      bare.kind === ts.SyntaxKind.NullKeyword
    )
  }
  /** Whether a binding is a global, a name the runtime binds (`globalThis`) or an import. */
  const isOutside = (binding: Binding): boolean =>
    typeof binding === 'string' ||
    (binding.declarations ?? []).length === 0 ||
    (binding.declarations ?? []).some(isImportDeclaration)
  /**
   * Whether a binding is a local the file fills only with values it makes: a local function,
   * class, enum or namespace, or a variable declared and set only to fresh values.
   */
  const ownsValue = (binding: Binding): boolean =>
    typeof binding !== 'string' &&
    !isOutside(binding) &&
    (binding.declarations ?? []).every(
      (declaration) =>
        isTypeDeclaration(declaration) ||
        (judgedDeclaration(declaration) !== undefined &&
          (!ts.isVariableDeclaration(declaration) ||
            declaration.initializer === undefined ||
            isFresh(declaration.initializer))),
    ) &&
    (writes.get(binding) ?? []).every((value) => value !== null && isFresh(value))
  /**
   * Whether writing members onto an object can change a value the file does not own: anything
   * but a fresh value, a local that holds only fresh values or the `this` of a class being built,
   * so a member chain (`Object.prototype`, `o.p`), a call's result or a built key is shared.
   */
  const writesShared = (target: ts.Expression): boolean => {
    const at = unwrapExpression(target)
    if (ts.isIdentifier(at)) return !ownsValue(bindingOf(at))
    if (at.kind === ts.SyntaxKind.ThisKeyword) return !buildsThis(at)
    return !isFresh(at)
  }
  /** Whether a timer is handed a function, not text: an inline one, or a name holding only one. */
  const handsFunction = (handed: ts.Expression): boolean => {
    const bare = unwrapExpression(handed)
    if (isInlineFunction(bare)) return true
    const binding = ts.isIdentifier(bare) ? bindingOf(bare) : undefined
    return (
      binding !== undefined &&
      typeof binding !== 'string' &&
      !isOutside(binding) &&
      !writes.has(binding) &&
      (binding.declarations ?? []).every(
        (declaration) =>
          ts.isFunctionDeclaration(declaration) ||
          (ts.isVariableDeclaration(declaration) &&
            declaration.initializer !== undefined &&
            isInlineFunction(unwrapExpression(declaration.initializer))),
      )
    )
  }
  /** Whether a name of the global object is used but through a spelled member or `typeof`. */
  const opensGlobalObject = (binding: Binding, uses: readonly ts.Identifier[]): boolean =>
    GLOBAL_OBJECTS.has(nameOf(binding)) &&
    isOutside(binding) &&
    uses.some((ref) => {
      const at = pastCasts(ref)
      const parent = at.parent
      return !(
        ts.isTypeOfExpression(parent) ||
        ((ts.isPropertyAccessExpression(parent) ||
          (ts.isElementAccessExpression(parent) &&
            literalKey(parent.argumentExpression) !== undefined)) &&
          parent.expression === at)
      )
    })
  /**
   * Whether a use of a global or an import leaves it as it is: a call or `new` of it, a method
   * called directly off it (`Array.isArray(…)`, one member deep), or the right of `instanceof`;
   * not a member read uncalled (`Dexie.prototype`), a call deeper in (`X.prototype.valueOf()`),
   * a member written (`Array.from = …`), handed on or extended, nor it handed on
   * (`Object.assign(Array, …)`).
   */
  const keepsInPlace = (ref: ts.Identifier): boolean => {
    const at = pastCasts(ref)
    const parent = at.parent
    return (
      calledBy(at) !== undefined ||
      ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === at &&
        calledBy(pastCasts(parent)) !== undefined) ||
      (ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
        parent.right === at)
    )
  }
  /**
   * Where a use of a value hands it on: into a call, as an argument or inside one (`f(A)`,
   * `f({ a: A })`, `f(A.prototype)`), or returned (true); or into the bindings it is stored in
   * (`const A = Array`, `o.a = A`, `const { p } = A`), followed through casts, member chains,
   * literals, spreads, `await` and `?:`/`??`/`||`/`&&`/`,`. Anywhere else it is used up (none).
   */
  const handedTo = (ref: ts.Identifier): boolean | readonly ts.Identifier[] => {
    for (let at = chainTop(ref); ;) {
      const parent = at.parent
      if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== at)
        return true
      if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === at))
        return true
      if (ts.isVariableDeclaration(parent) && parent.initializer === at)
        return boundIdentifiers(parent.name)
      if (
        ts.isBinaryExpression(parent) &&
        parent.right === at &&
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const target = calleeRoot(parent.left)
        return target === undefined || isDestructuringTarget(parent) ? true : [target]
      }
      const carries =
        isCastWrapper(parent) ||
        ts.isAwaitExpression(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isSpreadAssignment(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        ts.isObjectLiteralExpression(parent) ||
        ts.isShorthandPropertyAssignment(parent) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === at) ||
        (ts.isConditionalExpression(parent) && parent.condition !== at) ||
        (ts.isBinaryExpression(parent) &&
          (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            (parent.operatorToken.kind === ts.SyntaxKind.CommaToken && parent.right === at)))
      if (!carries) return false
      at = parent
    }
  }
  /**
   * The bindings that hold a global or an import, or a local stored from one through any chain
   * (`const A = Array`), with whether any of them is handed on into a call or returned out of
   * sight (`merge(Array, …)`, `setWith({ a: String }, …)`), where its members may be written.
   * A use that keeps it in place (`Array.isArray(…)`, `new Dexie(…)`) hands nothing on.
   */
  const { shared, handsShared } = ((): {
    readonly shared: ReadonlySet<Binding>
    readonly handsShared: boolean
  } => {
    const queue = [...refs.keys()].filter(
      (binding) => isOutside(binding) && !FIXED_GLOBALS.has(nameOf(binding)),
    )
    const held = new Set<Binding>(queue)
    let handed = false
    for (let index = 0; index < queue.length; index++)
      for (const ref of refs.get(queue[index] as Binding) ?? []) {
        if (keepsInPlace(ref) || writeOf(ref) !== undefined) continue
        const into = handedTo(ref)
        if (into === true) handed = true
        else if (into !== false)
          for (const name of into) {
            const binding = bindingOf(name)
            if (!held.has(binding)) {
              held.add(binding)
              queue.push(binding)
            }
          }
      }
    return { shared: held, handsShared: handed }
  })()
  /**
   * Whether a `set` call can write members onto its first argument: one off anything but a name
   * holding no global or import (`Reflect.set(o, …)`, an alias of `Reflect`, a call's result), not
   * a map or params of the file's own (`p.set(k, v)`).
   */
  const setsMembers = (call: ts.CallExpression): boolean => {
    const callee = unwrapExpression(call.expression)
    const root = calleeRoot(callee)
    return (
      !(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) ||
      root === undefined ||
      shared.has(bindingOf(root))
    )
  }
  for (const call of setCalls)
    if (setsMembers(call)) memberWrites.push(call.arguments[0] as ts.Expression)
  /** Whether a timer is spelled anywhere but as the name of a direct call (`const st = setTimeout`). */
  const takesTimer = [...TEXT_TIMERS].some(
    (name) => (spellings.get(name) ?? 0) > (timerCalls.get(name) ?? 0),
  )
  /**
   * Whether no value in the file can be judged, as any may change out of sight: the file writes
   * members onto a value it does not own (a global, an import, a prototype, a call's result, a
   * member, a method's `this`) or reads a prototype off one, takes a member writer uncalled
   * (`Object.assign.call`), spells `eval` or `Function`, hands a timer text, or reaches the global
   * object by a key it does not spell; or hands a global or an import (or a local holding one) on
   * into a call, takes a timer uncalled, spells a loader (`__non_webpack_require__`) or loads a
   * builtin module that runs code (`vm`, `child_process`) (#731 review 4).
   */
  const unjudgeable =
    writerTaken ||
    handsShared ||
    takesTimer ||
    loadsCodeRunner ||
    memberWrites.some(writesShared) ||
    [...CODE_FROM_TEXT, ...CODE_LOADERS].some((name) => spellings.has(name)) ||
    !timed.every(handsFunction) ||
    [...refs].some(([binding, uses]) => opensGlobalObject(binding, uses))
  /**
   * Whether the file leaves a global or an import as it came in: every use keeping it in place,
   * and a global spelled nowhere else, so no declaration, assignment, member, key or string
   * (`globalThis.Array = …`, `{ mk: q }`, `Reflect.set(g, 'Array', q)`) can stand in for it.
   */
  const keptInPlace = (binding: Binding, name: string): boolean => {
    const uses = refs.get(binding) ?? []
    return (
      uses.every(keepsInPlace) &&
      (typeof binding !== 'string' || spellings.get(name) === uses.length)
    )
  }
  /**
   * The modules the file uses some import of other than in place (`merge(D, …)` of
   * `import * as D`), so every import of them (`Dexie` beside `D`) may change out of sight.
   */
  const movedModules = new Set(
    [...refs.keys()].flatMap((binding) =>
      typeof binding === 'string' || keptInPlace(binding, binding.name)
        ? []
        : (binding.declarations ?? []).filter(isImportDeclaration).map(importedModule),
    ),
  )
  /** Whether a callee is `from` off a builtin (`Array.from`) the file leaves in place, no query. */
  const isBuiltinFrom = (callee: ts.Expression): boolean => {
    const receiver =
      ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
        ? unwrapExpression(callee.expression)
        : undefined
    if (
      receiver === undefined ||
      calleeName(callee) !== 'from' ||
      !ts.isIdentifier(receiver) ||
      !BUILTIN_FROM_RECEIVERS.has(receiver.text)
    )
      return false
    const binding = bindingOf(receiver)
    return !unjudgeable && typeof binding === 'string' && keptInPlace(binding, receiver.text)
  }
  /**
   * Whether a use keeps a binding's value in view: a write to it, a direct call (`tx(…)`) or a
   * method called off it (`db.table(…)`). Any other use (handed on, aliased, exported, a member
   * set on it) lets the value change out of sight.
   */
  const staysLocal = (ref: ts.Identifier): boolean => {
    const at = pastCasts(ref)
    const parent = at.parent
    if (writeOf(ref) !== undefined || (ts.isCallExpression(parent) && parent.expression === at))
      return true
    if (
      !(ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) ||
      parent.expression !== at
    )
      return false
    const access = pastCasts(parent)
    return ts.isCallExpression(access.parent) && access.parent.expression === access
  }
  /**
   * Judges a sink-named binding by every node that can put a value in it: its declarations, its
   * assignments and what each call made through it is handed (`db.set('q', …)`), read whole,
   * nested functions included. A local binding those read is followed the same way, through any
   * chain: its declarations, its assignments, its members set (`o.e = …`) and what a call or `new`
   * of it or through it is handed; any other use of it must lie in what is read, else it is
   * handed on out of sight. A name declared inside the node read is read with it; an import of a
   * plain package or a name the file never declares is read as it is (a sink or not), with what
   * each call made through it is handed, if the file leaves it in place and it is not the global
   * object. Undefined, so not judged, for an exported binding, one a use lets out of view, and a
   * value from a parameter, a destructure, a catch or loop variable, an ambient declaration, a
   * write not modelled, a name the runtime binds, what a caller hands in (`this`, `yield`), a
   * module not followed (another repo file or this one, a SQL module, a database-named package, a
   * load by a built name) or a `require` member; and for every binding in an `unjudgeable` file.
   */
  const judge = (binding: ts.Symbol): Judgement | undefined => {
    const reads: Binding[] = []
    let readsSink = false
    let opaque = false
    const roots: ts.Node[] = []
    const visited = new Set<Binding>([binding])
    const followed: ts.Symbol[] = []
    const take = (each: ts.Symbol, judging: boolean): void => {
      if (exported.has(each)) opaque = true
      for (const declaration of each.declarations ?? []) {
        if (isTypeDeclaration(declaration)) continue
        const source = judgedDeclaration(declaration)
        if (source === undefined) opaque = true
        else roots.push(source)
      }
      for (const value of writes.get(each) ?? []) {
        if (value === null) opaque = true
        else roots.push(value)
      }
      for (const ref of refs.get(each) ?? []) {
        if (judging && !staysLocal(ref)) opaque = true
        const top = chainTop(ref)
        const call = calledBy(top)
        if (call !== undefined) roots.push(...(call.arguments ?? []))
        else if (top !== pastCasts(ref)) {
          const value = writeOf(top)
          if (value === null) opaque = true
          else if (value !== undefined) roots.push(value)
        }
      }
    }
    const follow = (each: Binding, name: string, root: ts.Node): void => {
      if (visited.has(each)) return
      const all = typeof each === 'string' ? [] : (each.declarations ?? [])
      if (typeof each === 'string' || all.some(isImportDeclaration)) {
        visited.add(each)
        // Read as it is only if kept in place, from a plain package whose every import is kept in
        // place, and not the global object; then what each call made through it is handed is read
        // too (`Dexie.use(sql)`).
        if (
          (typeof each === 'string' && !KEPT_GLOBALS.has(name)) ||
          GLOBAL_OBJECTS.has(name) ||
          !keptInPlace(each, name) ||
          all.some(
            (declaration) =>
              isImportDeclaration(declaration) &&
              (!isPlainPackage(importedModule(declaration)) ||
                movedModules.has(importedModule(declaration))),
          )
        )
          opaque = true
        else
          for (const ref of refs.get(each) ?? [])
            roots.push(...(calledBy(chainTop(ref))?.arguments ?? []))
        return
      }
      // A name the runtime binds (`arguments`, `globalThis`) has no declaration to judge.
      if (name === 'arguments' || all.length === 0) {
        opaque = true
        return
      }
      const declarations = all.filter((declaration) => !isTypeDeclaration(declaration))
      if (declarations.every((declaration) => isWithin(declaration, root))) return
      visited.add(each)
      followed.push(each)
      take(each, false)
    }
    const read = (node: ts.Node, root: ts.Node, nested: boolean): void => {
      // What a caller or the runtime hands in: the receiver, a resumed value, the call's target.
      if (
        node.kind === ts.SyntaxKind.ThisKeyword ||
        node.kind === ts.SyntaxKind.SuperKeyword ||
        ts.isMetaProperty(node) ||
        ts.isYieldExpression(node)
      )
        opaque = true
      // A load of a SQL module is a sink; of a repo module, by a built name or of a database
      // client, it is not followed, so the value is not judged.
      if (loadsSqlModule(node)) readsSink = true
      else if (ts.isCallExpression(node) && isLoadCall(node) && !isPlainPackage(loadedModule(node)))
        opaque = true
      if (ts.isIdentifier(node) && !declaresName(node) && !ts.isPartOfTypeNode(node)) {
        const each = bindingOf(node)
        reads.push(each)
        follow(each, node.text, root)
      }
      const access =
        ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node : undefined
      const member = access === undefined ? undefined : calleeName(access)
      // A module loaded off another object (`window.require('pg')`) is loaded out of sight.
      if (member === 'require') opaque = true
      if (
        access !== undefined &&
        !isBuiltinFrom(access) &&
        (member === undefined ? !nested : SQL_SINK_ROOTS.has(member) || SQL_SINK_CALLS.has(member))
      )
        readsSink = true
      ts.forEachChild(node, (child) => read(child, root, nested || isRunnable(node)))
    }
    if ((binding.declarations ?? []).every(isTypeDeclaration)) return undefined
    take(binding, true)
    for (let index = 0; index < roots.length && !opaque; index++) {
      const root = roots[index] as ts.Node
      read(root, root, false)
    }
    const inView = (ref: ts.Identifier): boolean => {
      const top = chainTop(ref)
      return (
        calledBy(top) !== undefined ||
        writeOf(top) !== undefined ||
        roots.some((root) => isWithin(top, root))
      )
    }
    return opaque || !followed.every((each) => (refs.get(each) ?? []).every(inView))
      ? undefined
      : { reads, readsSink }
  }
  /** The sink-named bindings the scan can judge, each with what its value is read from. */
  const judged = new Map<Binding, Judgement>()
  for (const binding of [...refs.keys()]) {
    const name = nameOf(binding)
    if (
      unjudgeable ||
      typeof binding === 'string' ||
      !(SQL_SINK_ROOTS.has(name) || SQL_SINK_CALLS.has(name))
    )
      continue
    const judgement = judge(binding)
    if (judgement !== undefined) judged.set(binding, judgement)
  }
  /** The judged sink-named bindings whose value reads a sink, so they are sinks after all. */
  const judgedSinks = new Set<Binding>()
  /** Whether a binding is a sink receiver: a sink import, load or alias, or `sql`/`db`/`tx` unjudged. */
  const isSinkBinding = (binding: Binding): boolean =>
    sinks.has(binding) ||
    (SQL_SINK_ROOTS.has(nameOf(binding)) && (!judged.has(binding) || judgedSinks.has(binding)))
  /** Whether a name called directly is a sink by its own name (`execute(…)`), unless judged harmless. */
  const isNamedSinkCallee = (binding: Binding): boolean =>
    SQL_SINK_CALLS.has(nameOf(binding)) && (!judged.has(binding) || judgedSinks.has(binding))
  // A local alias of a sink is one too, through any chain of aliases, and a judged sink-named local
  // is one when its value reads a sink.
  for (let grown = true; grown;) {
    grown = false
    for (const { targets, root } of aliases)
      if (isSinkBinding(root) && targets.some((target) => !sinks.has(target))) {
        for (const target of targets) sinks.add(target)
        grown = true
      }
    for (const [binding, { reads, readsSink }] of judged)
      if (
        !judgedSinks.has(binding) &&
        (readsSink || reads.some((each) => isSinkBinding(each) || isNamedSinkCallee(each)))
      ) {
        judgedSinks.add(binding)
        grown = true
      }
  }
  const settled = new Map<string, Map<unknown, boolean>>()
  /** Memoised by kind and key, and false while a cycle is still being judged. */
  const memo = (kind: string, key: unknown, judge: () => boolean): boolean => {
    let byKey = settled.get(kind)
    if (byKey === undefined) settled.set(kind, (byKey = new Map()))
    const known = byKey.get(key)
    if (known !== undefined) return known
    byKey.set(key, false)
    const result = judge()
    byKey.set(key, result)
    return result
  }
  /**
   * The functions a binding provably holds: every value declaration of it a function declaration
   * or a variable initialized to an inline function, and never written; else undefined.
   */
  const heldFunctions = (binding: Binding): readonly ts.FunctionLikeDeclaration[] | undefined => {
    const held = functionsByBinding.get(binding)
    if (typeof binding === 'string' || held === undefined || writes.has(binding)) return undefined
    const proven = (binding.declarations ?? []).every(
      (declaration) =>
        isTypeDeclaration(declaration) ||
        ts.isFunctionDeclaration(declaration) ||
        (ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined &&
          isInlineFunction(unwrapExpression(declaration.initializer))),
    )
    return proven ? held : undefined
  }
  const parametersFlow = (fn: ts.SignatureDeclaration): boolean =>
    fn.parameters.some((parameter) =>
      boundIdentifiers(parameter.name).some((name) => bindingFlows(bindingOf(name), false)),
    )
  /** Whether any function called by this name as a member (`o.t()`) hands a parameter to a sink. */
  const isSinkMethod = (name: string): boolean =>
    memo('method', name, () => (functionsByName.get(name) ?? []).some(parametersFlow))
  /** Whether a function a binding holds hands a parameter on to a sink; unproven, any so named. */
  const isSinkFunction = (binding: Binding): boolean =>
    memo('fn', binding, () => {
      const held = heldFunctions(binding)
      return held === undefined ? isSinkMethod(nameOf(binding)) : held.some(parametersFlow)
    })
  const isSink = (callee: ts.Expression): boolean => {
    const bare = unwrapExpression(callee)
    if (isInlineFunction(bare)) return parametersFlow(bare)
    if (ts.isIdentifier(bare)) {
      const binding = bindingOf(bare)
      return isSinkBinding(binding) || isNamedSinkCallee(binding) || isSinkFunction(binding)
    }
    const name = calleeName(bare)
    const root = calleeRoot(bare)
    const binding = root === undefined ? undefined : bindingOf(root)
    return (
      (name !== undefined &&
        ((SQL_SINK_CALLS.has(name) && !isBuiltinFrom(bare)) || isSinkMethod(name))) ||
      (binding !== undefined && (isSinkBinding(binding) || isSinkFunction(binding)))
    )
  }
  /** Whether a call argument is a function whose parameters flow, so the call is a sink. */
  const isSinkCallback = (argument: ts.Expression): boolean => {
    const bare = unwrapExpression(argument)
    if (isInlineFunction(bare)) return parametersFlow(bare)
    if (ts.isIdentifier(bare)) {
      const binding = bindingOf(bare)
      return isSinkFunction(binding) || sinks.has(binding)
    }
    // A sink handed on as the callback itself (`.then(sql.raw)`).
    return (
      (ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare)) && isSink(bare)
    )
  }
  /** Whether a binding's value flows: `direct` when it holds the string itself, not a call's result. */
  const bindingFlows = (binding: Binding, direct: boolean): boolean =>
    memo(
      `binding:${direct}`,
      binding,
      () =>
        (direct && exported.has(binding)) ||
        (refs.get(binding) ?? []).some((ref) => flows(ref, direct)),
    )
  /** Whether any binding so named flows, for a method or property no binding holds. */
  const nameFlows = (name: string, direct: boolean): boolean =>
    (byName.get(name) ?? []).some((binding) => bindingFlows(binding, direct))
  /**
   * Whether a call of a function flows: through the binding holding it (any binding so named when
   * none does), or as a member so named (`o.t()`).
   */
  const calledFlows = (binding: Binding | undefined, name: string, direct: boolean): boolean =>
    memo(`call:${direct}`, binding ?? `.${name}`, () =>
      [
        ...(binding === undefined
          ? (byName.get(name) ?? []).flatMap((each) => refs.get(each) ?? [])
          : (refs.get(binding) ?? [])),
        ...(members.get(name) ?? []),
      ].some((ref) => {
        const at = pastCasts(ref)
        const parent = at.parent
        if (ts.isCallExpression(parent) && parent.expression === at) return flows(parent, direct)
        if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
          return calledFlows(bindingOf(parent.name), parent.name.text, direct)
        // A getter read, or the function handed on: its value flows only into a sink.
        return flows(at, false)
      }),
    )
  /**
   * Whether a function whose sole return is the string itself flows: its result does, or the
   * function stands for the string as a name or default export would (`export const n = () => 'goals'`).
   */
  const constantFlows = (fn: ts.FunctionLikeDeclaration): boolean => {
    const name = functionName(fn)
    const holder = functionHolder(fn)
    return (
      resultFlows(fn, true) ||
      (holder !== undefined
        ? bindingFlows(bindingOf(holder), true)
        : name === undefined
          ? flows(pastCasts(fn), true)
          : nameFlows(name, true))
    )
  }
  /** Whether what a function returns flows: a call of it, by name, in place, or as a callback. */
  const resultFlows = (fn: ts.FunctionLikeDeclaration, direct: boolean): boolean =>
    memo(`ret:${direct}`, fn, () => {
      const name = functionName(fn)
      const holder = functionHolder(fn)
      if (name !== undefined)
        return calledFlows(holder === undefined ? undefined : bindingOf(holder), name, direct)
      const at = pastCasts(fn)
      return ts.isCallExpression(at.parent) && at.parent.expression === at
        ? flows(at.parent, direct)
        : flows(at, false)
    })
  const flows = (value: ts.Node, direct: boolean): boolean => {
    let node = value
    let parent = node.parent
    // Whether `node` is still the string itself rather than a value derived from it.
    let whole = direct
    for (;;) {
      if (
        isCastWrapper(parent) ||
        ts.isAwaitExpression(parent) ||
        (ts.isConditionalExpression(parent) && parent.condition !== node) ||
        (ts.isBinaryExpression(parent) && LOGICAL_OPERATORS.has(parent.operatorToken.kind))
      ) {
        node = parent
        parent = node.parent
      } else if (
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        if (isText(parent.left === node ? parent.right : parent.left)) whole = false
        node = parent
        parent = node.parent
      } else if (ts.isTemplateSpan(parent) && parent.expression === node) {
        const tagged = parent.parent.parent
        if (ts.isTaggedTemplateExpression(tagged)) return isSink(tagged.tag) || flows(tagged, false)
        if (hasText(parent.parent)) whole = false
        node = parent.parent
        parent = node.parent
      } else if (
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      ) {
        // A method called on it (`t.trim()`): its result is derived from the string, and a
        // callback the method is handed (`.then((n) => sql.raw(n))`) may take it.
        if (parent.parent.arguments.some(isSinkCallback)) return true
        node = parent.parent
        parent = node.parent
        whole = false
      } else break
    }
    if (ts.isTaggedTemplateExpression(parent) && parent.template === node)
      return isSink(parent.tag) || flows(parent, false)
    // A `new` argument flows when it is the string itself (`new Wrapped('goals')`); a derived
    // value (`new Error('unknown ' + key)`) only into a SQL sink or a flowing result.
    if (ts.isNewExpression(parent))
      return (
        parent.arguments?.includes(node as ts.Expression) === true &&
        (whole || isSink(parent.expression) || flows(parent, false))
      )
    if (ts.isCallExpression(parent))
      return (
        parent.arguments.includes(node as ts.Expression) &&
        (isSink(parent.expression) || parent.arguments.some(isSinkCallback) || flows(parent, false))
      )
    if (
      (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) &&
      parent.initializer === node
    )
      return boundIdentifiers(parent.name).some((name) => bindingFlows(bindingOf(name), whole))
    if (ts.isShorthandPropertyAssignment(parent) && parent.objectAssignmentInitializer === node)
      return bindingFlows(bindingOf(parent.name), whole)
    if (
      ts.isBinaryExpression(parent) &&
      parent.right === node &&
      ASSIGNMENT_OPERATORS.has(parent.operatorToken.kind)
    ) {
      const target = unwrapExpression(parent.left)
      return (
        (ts.isIdentifier(target) ? bindingFlows(bindingOf(target), whole) : whole) ||
        flows(parent, whole)
      )
    }
    // The literal itself, past casts and `await` only, is a constant (`() => 'goals'`).
    let bare = value
    while (isCastWrapper(bare.parent) || ts.isAwaitExpression(bare.parent)) bare = bare.parent
    const constant = whole && ts.isStringLiteralLike(value) && bare === node
    if (ts.isReturnStatement(parent)) {
      const fn = enclosingFunction(parent)
      if (fn === undefined) return false
      return constant && soleReturn(fn) ? constantFlows(fn) : resultFlows(fn, whole)
    }
    if (ts.isArrowFunction(parent) && parent.body === node)
      return constant ? constantFlows(parent) : resultFlows(parent, whole)
    return (
      whole &&
      (((ts.isPropertyDeclaration(parent) || ts.isEnumMember(parent)) &&
        parent.initializer === node) ||
        ts.isExportAssignment(parent) ||
        ts.isExportSpecifier(parent))
    )
  }
  return (literal) => flows(literal, true)
}

/** Whether a template piece is a whole text of a `sql`-tagged template (`sql`goals``, `${a}goals${b}`). */
function isSqlTemplatePiece(piece: ts.Node): boolean {
  let template: ts.Node
  if (ts.isNoSubstitutionTemplateLiteral(piece)) template = piece
  else if (ts.isTemplateHead(piece)) template = piece.parent
  else if (ts.isTemplateMiddle(piece) || ts.isTemplateTail(piece)) template = piece.parent.parent
  else return false
  const tagged = template.parent
  return ts.isTaggedTemplateExpression(tagged) && calleeName(tagged.tag) === 'sql'
}

/** The name a call's callee ends in: `f` of `f()`, `a.f()` or `a['f']()`, else undefined. */
function calleeName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isElementAccessExpression(callee)) return literalKey(callee.argumentExpression)
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined
}

/** Whether a node only wraps its expression: parentheses, `as`, `satisfies`, a `<T>` cast or `!`. */
function isCastWrapper(node: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
}

/** Whether a file is the schema module itself, whose own table names are its definitions. */
function isSchemaFile(file: string): boolean {
  return file.replace(/\.(?:[cm]?[jt]sx?)$/, '').replace(/\/index$/, '') === SCHEMA_PATH
}

/** A source's goal table names in text: in SQL or a table-naming call, and as bare strings. */
interface RawGoalTableNames {
  readonly named: readonly string[]
  /** Reported after the table constructor and dialect rules, whose arguments are bare names too. */
  readonly bare: readonly string[]
}

const RAW_TABLE_CACHE: SourceCache<RawGoalTableNames> = new Map()
/**
 * The goal tables a source names in raw SQL, each with its line: every string and template text
 * (module specifiers and comments aside) is read by `goalTableInSql`.
 */
function rawGoalTableNames(source: string, file: string): RawGoalTableNames {
  return cachedFor(RAW_TABLE_CACHE, file, source, () => scanRawGoalTableNames(source, file))
}
/** `rawGoalTableNames`, uncached. */
function scanRawGoalTableNames(source: string, file: string): RawGoalTableNames {
  const tree = parsed(source, file)
  const found: string[] = []
  const bareFound: string[] = []
  // Built only for a file holding a whole goal table name, since it indexes every name.
  let isBareFlow: ((literal: ts.Node) => boolean) | undefined
  const isSpecifier = (node: ts.Node): boolean =>
    ts.isImportDeclaration(node.parent) ||
    ts.isExportDeclaration(node.parent) ||
    ts.isExternalModuleReference(node.parent) ||
    (ts.isCallExpression(node.parent) && isLoadCall(node.parent))
  const visit = (node: ts.Node): void => {
    // A template is also read whole, each value a placeholder name, so SQL split by `${}` is seen.
    const text = ts.isTemplateExpression(node)
      ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' _ ')
      : ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ? node.text
        : undefined
    if (text !== undefined && !isSpecifier(node)) {
      const table = goalTableInSql(text)
      // A bare string equal to a table name is not read (`keywords: ['measures']` is real UI
      // text); only one handed (past casts, or in an array) to a call or `new` that turns it into
      // a table (`TABLE_NAMING_CALLS`), or a whole text of a `sql` template.
      let argument: ts.Node = node
      while (isCastWrapper(argument.parent) || ts.isArrayLiteralExpression(argument.parent))
        argument = argument.parent
      const call = argument.parent
      const callee =
        (ts.isCallExpression(call) || ts.isNewExpression(call)) &&
        call.arguments?.some((each) => each === argument) === true
          ? calleeName(call.expression)
          : undefined
      const namer =
        callee !== undefined && TABLE_NAMING_CALLS.has(callee)
          ? callee
          : isSqlTemplatePiece(node)
            ? 'sql'
            : undefined
      // A raw text, or a `sql` template's first piece, whose first SQL token is a goal table
      // (`sql.raw('goals g')`, ``.from(sql`goals g`)``) names it too.
      const whole =
        namer === undefined
          ? undefined
          : ((RAW_TEXT_CALLS.has(namer) ? WHOLE_GOAL_TABLE_ANY_CASE : WHOLE_GOAL_TABLE).exec(
              text,
            )?.[1] ??
            (LEADING_TABLE_CALLS.has(namer) ||
            (namer === 'sql' &&
              (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)))
              ? leadingGoalTable(text)
              : undefined))
      // Any other whole goal table name that flows on as a value (`const t = 'goals'`, later
      // `sql.raw(t)`), in any case but the heading word ("Goals").
      const bare =
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        !HEADING_WORD.test(text) &&
        WHOLE_GOAL_TABLE_ANY_CASE.test(text) &&
        (isBareFlow ??= bareFlows(tree, file))(node)
          ? WHOLE_GOAL_TABLE_ANY_CASE.exec(text)?.[1]
          : undefined
      if (table !== undefined)
        found.push(`names ${table.toLowerCase()} in SQL at line ${lineOf(tree, node)}`)
      else if (whole !== undefined)
        found.push(`names ${whole.toLowerCase()} as a table name at line ${lineOf(tree, node)}`)
      else if (bare !== undefined)
        bareFound.push(`names ${bare.toLowerCase()} as a bare string at line ${lineOf(tree, node)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return { named: found, bare: bareFound }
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

/** A `require()` or `import()` of a drizzle-orm module, by its literal argument. */
function loadsDrizzle(node: ts.Node): node is ts.CallExpression {
  const [argument] = ts.isCallExpression(node) && isLoadCall(node) ? node.arguments : []
  const bare = argument === undefined ? undefined : unwrapExpression(argument)
  return bare !== undefined && ts.isStringLiteralLike(bare) && isDrizzleModule(bare.text)
}

/** Where a load's module value lands: the load past its casts and `await`s, and whether it is settled (a `require`, or an awaited `import()` rather than its promise). */
interface LoadValue {
  readonly wrapped: ts.Node
  readonly settled: boolean
}

/** The module value a `require()` or `import()` call yields, as `LoadValue` describes. */
function loadValue(load: ts.CallExpression): LoadValue {
  let wrapped: ts.Node = load
  let awaited = false
  while (isCastWrapper(wrapped.parent) || ts.isAwaitExpression(wrapped.parent)) {
    awaited ||= ts.isAwaitExpression(wrapped.parent)
    wrapped = wrapped.parent
  }
  return { wrapped, settled: awaited || load.expression.kind !== ts.SyntaxKind.ImportKeyword }
}

/**
 * The 1-based lines, ascending, where a source takes any of `names` from drizzle-orm (any entry
 * point): a value import or re-export of one, any `export *` of a drizzle module, a destructure
 * of one (or a rest, or a computed key) off a `require()` or awaited `import()` of one, a member
 * of such a load that is one or is computed, and a drizzle namespace (`import * as`, a default
 * import, `import =`, or a load held whole in a name) used as anything but `ns.<another name>`
 * (type uses aside). Any other use of a load (an un-awaited `import()`, a load handed on) fails.
 */
function drizzleNameLines(tree: ts.SourceFile, names: ReadonlySet<string>): number[] {
  const lines = new Set<number>()
  const namespaces = new Set<string>()
  const declarations = new Set<ts.Node>()
  const fromDrizzle = (specifier: ts.Expression | undefined): boolean =>
    specifier !== undefined && ts.isStringLiteral(specifier) && isDrizzleModule(specifier.text)
  const hold = (name: ts.Identifier): void => {
    namespaces.add(name.text)
    declarations.add(name)
  }
  const collect = (node: ts.Node): void => {
    const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
    if (
      ts.isImportDeclaration(node) &&
      fromDrizzle(node.moduleSpecifier) &&
      clause?.isTypeOnly === false
    ) {
      if (clause.name !== undefined) hold(clause.name)
      if (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings))
        hold(clause.namedBindings.name)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      fromDrizzle(node.moduleReference.expression)
    )
      hold(node.name)
    else if (loadsDrizzle(node)) {
      const { wrapped, settled } = loadValue(node)
      const holder = wrapped.parent
      if (settled && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
        hold(holder.name)
    }
    ts.forEachChild(node, collect)
  }
  collect(tree)
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node)) {
      const clause = node.parent.parent
      if (
        names.has((node.propertyName ?? node.name).text) &&
        !node.isTypeOnly &&
        !clause.isTypeOnly &&
        fromDrizzle(clause.parent.moduleSpecifier)
      )
        lines.add(lineOf(tree, node))
    } else if (
      ts.isExportDeclaration(node) &&
      fromDrizzle(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      const clause = node.exportClause
      if (clause === undefined || ts.isNamespaceExport(clause)) lines.add(lineOf(tree, node))
      else
        for (const element of clause.elements)
          if (!element.isTypeOnly && names.has((element.propertyName ?? element.name).text))
            lines.add(lineOf(tree, element))
    } else if (loadsDrizzle(node)) {
      const { wrapped, settled } = loadValue(node)
      const holder = wrapped.parent
      const member =
        (ts.isPropertyAccessExpression(holder) || ts.isElementAccessExpression(holder)) &&
        holder.expression === wrapped
          ? memberName(holder).name
          : undefined
      if (!settled) lines.add(lineOf(tree, node))
      else if (ts.isVariableDeclaration(holder) && ts.isObjectBindingPattern(holder.name)) {
        for (const element of holder.name.elements) {
          const key = bindingKey(element)
          if (element.dotDotDotToken !== undefined || key === undefined || names.has(key))
            lines.add(lineOf(tree, element))
        }
      } else if (!(ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))) {
        if (member === undefined || names.has(member)) lines.add(lineOf(tree, wrapped))
      }
    } else if (
      ts.isIdentifier(node) &&
      namespaces.has(node.text) &&
      !declarations.has(node) &&
      !isNamePosition(node) &&
      !ts.isPartOfTypeNode(node) &&
      !ts.isTypeQueryNode(node.parent)
    ) {
      const access = node.parent
      const named =
        ts.isPropertyAccessExpression(access) &&
        access.expression === node &&
        !names.has(access.name.text)
      if (!named) lines.add(lineOf(tree, node))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return [...lines].sort((a, b) => a - b)
}

/**
 * drizzle's pg-core table and view constructors (the `*WithSchema` ones exist at runtime only, not
 * in its types): with one, a walked file could define a goal table under a name of its own.
 * Other dialects' constructors are held by `FOREIGN_DIALECT`.
 */
const TABLE_CONSTRUCTORS: ReadonlySet<string> = new Set([
  'pgTable',
  'pgTableCreator',
  'pgTableWithSchema',
  'pgView',
  'pgViewWithSchema',
  'pgMaterializedView',
  'pgMaterializedViewWithSchema',
  'pgSchema',
  'PgTable',
  'PgSchema',
  'PgView',
  'PgMaterializedView',
])

/**
 * A drizzle-orm entry point of a dialect other than Postgres (`sqlite-core`, `mysql-core`,
 * `gel-core`, `singlestore-core`, or a path below one): each has table constructors of its own
 * whose tables drizzle's PgDialect renders as Postgres reads, so a walked file may load none.
 */
const FOREIGN_DIALECT = /^drizzle-orm\/(?!pg-core(?:\/|$))[^/]+-core(?:\/|$)/

/** The first module a source value-loads (as `valueSpecifiers` reads loads) that is a `FOREIGN_DIALECT`. */
function foreignDialectLoad(source: string, file: string): string | undefined {
  return valueSpecifiers(source, file).specifiers.find((specifier) =>
    FOREIGN_DIALECT.test(specifier),
  )
}

const CONSTRUCTOR_CACHE: SourceCache<readonly number[]> = new Map()
/** The 1-based lines where a source takes a table constructor from drizzle-orm (see `drizzleNameLines`). */
function tableConstructorLines(source: string, file: string): readonly number[] {
  return cachedFor(CONSTRUCTOR_CACHE, file, source, () =>
    drizzleNameLines(parsed(source, file), TABLE_CONSTRUCTORS),
  )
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
  const tree = parsed(source, file)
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

/** A guard file as the two guard checks read it: its tree, the local names of the table, the guard. */
interface GuardFile {
  readonly tree: ts.SourceFile
  readonly locals: ReadonlySet<string>
  readonly guard: ts.FunctionDeclaration | undefined
}

/** The local names a parsed file binds to the schema's `table` through a named import. */
function schemaLocals(tree: ts.SourceFile, file: string, table: string): ReadonlySet<string> {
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
  return locals
}

/** The local names `source` binds to the schema's `table`, and its top-level function `functionName`. */
function guardFile(source: string, file: string, table: string, functionName: string): GuardFile {
  const tree = parsed(source, file)
  return {
    tree,
    locals: schemaLocals(tree, file, table),
    guard: topLevelFunction(tree, functionName),
  }
}

/** A parsed file's first top-level function declaration named `name`. */
function topLevelFunction(tree: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  return tree.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
}

/** Whether an identifier is a direct argument of a call (`f(x)`), so the call only reads it. */
function isCallArgument(node: ts.Identifier): boolean {
  return (
    ts.isCallExpression(node.parent) && node.parent.arguments.some((argument) => argument === node)
  )
}

/**
 * Whether an identifier is a direct call argument, or a shorthand key (no default) of an object
 * literal that is itself a direct call argument (`logger.info({ userId })`): either way the call
 * only reads it, and nothing there can write it.
 */
function isCallOrShorthandArgument(node: ts.Identifier): boolean {
  const shorthand = node.parent
  return (
    isCallArgument(node) ||
    (ts.isShorthandPropertyAssignment(shorthand) &&
      shorthand.objectAssignmentInitializer === undefined &&
      ts.isCallExpression(shorthand.parent.parent) &&
      shorthand.parent.parent.arguments.some((argument) => argument === shorthand.parent))
  )
}

/** A call pinned to its callers' own first parameter (`pinnedCallLine`). */
interface CallPin {
  /** The top-level function whose every call is pinned. */
  readonly callee: string
  /** The top-level functions it may be called from. */
  readonly callers: readonly string[]
  /** The exact argument count, when one is pinned. */
  readonly arity?: number
  /** How a caller's body and its later parameters may name its first parameter. */
  readonly reads: (node: ts.Identifier) => boolean
}

/** `notGoalDoneEvent` reads a done bit for whatever id it is handed, so only `deletableEvent`'s own. */
function guardPin({ guard, caller }: GuardAllowance): CallPin {
  return { callee: guard, callers: [caller], arity: 1, reads: isCallArgument }
}

/** `deletableEvent` hands its id on to the guard, so it is called only with its callers' own. */
function entryPin({ caller, entries }: GuardAllowance): CallPin {
  return { callee: caller, callers: entries, reads: isCallOrShorthandArgument }
}

/**
 * The 1-based line of the first reference to `pin.callee` that is not a direct call inside one of
 * `pin.callers` (with `pin.arity` arguments, when pinned) whose first argument is that caller's
 * own first parameter (plain: no default, no rest), which the caller's body and its other
 * parameters (their defaults included) name only as `pin.reads` allows, so nothing there can
 * write, shadow or redeclare it. Pinned so, the callee runs only on the id the caller was handed.
 */
function pinnedCallLine(source: string, file: string, pin: CallPin): number | undefined {
  const tree = parsed(source, file)
  const callee = topLevelFunction(tree, pin.callee)
  const owners = pin.callers.flatMap((name) => {
    const caller = topLevelFunction(tree, name)
    if (caller?.body === undefined) return []
    const { body, parameters } = caller
    const [owner, ...others] = parameters
    if (
      owner === undefined ||
      !ts.isIdentifier(owner.name) ||
      owner.initializer !== undefined ||
      owner.dotDotDotToken !== undefined
    )
      return []
    const ownerName = owner.name.text
    let ownerOnlyRead = true
    const readsOwner = (node: ts.Node): void => {
      if (
        ts.isIdentifier(node) &&
        node.text === ownerName &&
        !isNamePosition(node) &&
        !pin.reads(node)
      )
        ownerOnlyRead = false
      ts.forEachChild(node, readsOwner)
    }
    readsOwner(body)
    for (const parameter of others) readsOwner(parameter)
    return ownerOnlyRead ? [{ body, ownerName }] : []
  })
  let line: number | undefined
  const visit = (node: ts.Node): void => {
    if (
      line === undefined &&
      ts.isIdentifier(node) &&
      node.text === pin.callee &&
      node !== callee?.name &&
      !isNamePosition(node)
    ) {
      const call = node.parent
      const [argument] = ts.isCallExpression(call) ? call.arguments : []
      const pinned =
        ts.isCallExpression(call) &&
        call.expression === node &&
        (pin.arity === undefined || call.arguments.length === pin.arity) &&
        argument !== undefined &&
        ts.isIdentifier(argument) &&
        owners.some(
          ({ body, ownerName }) =>
            node.pos >= body.pos && node.end <= body.end && argument.text === ownerName,
        )
      if (!pinned) line = lineOf(tree, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return line
}

/**
 * Every binding a parsed file makes other than by an import, by name (functions, classes,
 * variables, parameters, destructured names), judged file-wide: scopes are not told apart. A write
 * to a name (`name = …`, a compound assignment, `++` or `--`, a destructuring assignment, a
 * `for (name of …)` head) is a binding of it too, so a local the file ever reassigns is bound twice.
 */
function localBindings(tree: ts.SourceFile): ReadonlyMap<string, readonly ts.Node[]> {
  const bindings = new Map<string, ts.Node[]>()
  const bind = (name: string, node: ts.Node): void => {
    bindings.set(name, [...(bindings.get(name) ?? []), node])
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
    )
      bind(node.name.text, node)
    const written = writtenTarget(node)
    if (written !== undefined) for (const name of writtenNames(written)) bind(name, node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return bindings
}

/** What a node writes to: an assignment's left side, the operand of `++` or `--`, a `for … of` or `for … in` head. */
function writtenTarget(node: ts.Node): ts.Node | undefined {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
    return node.left
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)
  )
    return node.operand
  if (
    (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
    !ts.isVariableDeclarationList(node.initializer)
  )
    return node.initializer
  return undefined
}

/**
 * The plain names a write target writes, through brackets, casts and destructuring patterns (a
 * property's key is not one; a member `a.b` or `a[i]` writes no name). A default's value counts
 * too, which only fails closed.
 */
function writtenNames(target: ts.Node): readonly string[] {
  if (ts.isIdentifier(target)) return [target.text]
  if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) return []
  if (ts.isPropertyAssignment(target)) return writtenNames(target.initializer)
  const names: string[] = []
  ts.forEachChild(target, (child) => {
    names.push(...writtenNames(child))
  })
  return names
}

/** A `sql` template's value, in the text its pieces are joined with to be lexed (#737). */
const SQL_VALUE_MARK = '\u0000'
/**
 * A run of SQL operator characters, one operator as Postgres reads it (`<>`, `<<`, `=>`, `->>`),
 * stopping before a `--` or `/*` comment.
 */
const SQL_OPERATOR = /(?:[+*<>=~!@#%^&|`?]|-(?!-)|\/(?!\*))+/y
/** The comparison operators: a value they touch is folded into a condition. */
const SQL_FOLD_OPERATORS: ReadonlySet<string> = new Set(['=', '<>', '!=', '<', '>', '<=', '>='])
/** Words that fold the value on either side of them into a condition. */
const SQL_FOLD_WORDS: ReadonlySet<string> = new Set([
  'and',
  'or',
  'is',
  'in',
  'between',
  'like',
  'ilike',
])
/** Words that fold the value right after them: those, and a condition's lead (`where ${tie}`). */
const SQL_FOLD_LEADS: ReadonlySet<string> = new Set([
  ...SQL_FOLD_WORDS,
  'exists',
  'when',
  'where',
  'on',
  'having',
])
/** Words that fold the value right before them: those, and `not` (`${tie} not in (…)`). */
const SQL_FOLD_TRAILS: ReadonlySet<string> = new Set([...SQL_FOLD_WORDS, 'not'])
/** Words that end a `::` cast's type name (`::double precision or …` ends at `or`). */
const SQL_CAST_ENDS: ReadonlySet<string> = new Set([
  ...SQL_CLAUSE_WORDS,
  ...SQL_FOLD_LEADS,
  ...SQL_FOLD_TRAILS,
  'else',
  'end',
])

/** A token of a `sql` template's text, as judged beside one of its values (#737). */
interface FoldToken {
  /**
   * `word` is a bare word, lowercased, that may be a keyword. A word after `as` (an alias) or `.`
   * (a qualified name), `in` inside `position(…)`, a string and a quoted name are `other`.
   */
  readonly kind: 'word' | 'value' | 'operator' | 'punct' | 'other'
  readonly text: string
  /** For a value, which of the template's values it is. */
  readonly value?: number
}

/**
 * A `sql` template's text pieces lexed as one SQL text, each value a `value` token, with the file's
 * SQL lexer parts (`sqlCommentEnd`, `sqlStringEnd`, `quotedEnd`): comments are skipped, and
 * `'…'`, `E'…'`, `$tag$…$tag$` strings and `"…"` names are one token each (a value inside one is
 * no token at all).
 */
function sqlFoldTokens(texts: readonly string[]): readonly FoldToken[] {
  const marks = new Map<number, number>()
  const [head = '', ...rest] = texts
  let joined = head
  rest.forEach((text, value) => {
    marks.set(joined.length, value)
    joined += `${SQL_VALUE_MARK}${text}`
  })
  const tokens: FoldToken[] = []
  const callers: (string | undefined)[] = []
  const commentEnds = new Map<number, number | undefined>()
  let index = 0
  while (index < joined.length) {
    const char = joined.charAt(index)
    const commentEnd = sqlCommentEnd(joined, index, commentEnds)
    const quoted =
      sqlStringEnd(joined, index) ??
      (char === '"' ? quotedEnd(joined, index, '"', false) : undefined)
    SQL_WORD.lastIndex = index
    const word = SQL_WORD.exec(joined)?.[0]
    SQL_OPERATOR.lastIndex = index
    const operator = joined.startsWith('::', index) ? '::' : SQL_OPERATOR.exec(joined)?.[0]
    const previous = tokens.at(-1)
    let end = index + 1
    if (commentEnd !== undefined) {
      index = commentEnd
      continue
    }
    if (quoted !== undefined) {
      tokens.push({ kind: 'other', text: joined.slice(index, quoted) })
      end = quoted
    } else if (word !== undefined) {
      const text = word.toLowerCase()
      const named =
        (previous?.kind === 'word' && previous.text === 'as') ||
        (previous?.kind === 'punct' && previous.text === '.') ||
        (text === 'in' && callers.at(-1) === 'position')
      tokens.push({ kind: named ? 'other' : 'word', text })
      end = index + word.length
    } else if (marks.has(index)) tokens.push({ kind: 'value', text: char, value: marks.get(index) })
    else if (operator !== undefined) {
      tokens.push({ kind: 'operator', text: operator })
      end = index + operator.length
    } else if (SQL_PUNCTUATION.has(char)) {
      if (SQL_OPENERS.has(char)) callers.push(previous?.kind === 'word' ? previous.text : undefined)
      if (SQL_CLOSERS.has(char)) callers.pop()
      tokens.push({ kind: 'punct', text: char })
    } else if (!/\s/.test(char)) tokens.push({ kind: 'other', text: char })
    index = end
  }
  return tokens
}

/** Whether a token is a word of a `::` cast's type name. */
function isCastWord(token: FoldToken | undefined): boolean {
  return token?.kind === 'word' && !SQL_CAST_ENDS.has(token.text)
}

/** The index of a value's last token once its `::` casts are taken in (`::int`, `::double precision`). */
function pastSqlCasts(tokens: readonly FoldToken[], last: number): number {
  let at = last
  while (tokens[at + 1]?.kind === 'operator' && tokens[at + 1]?.text === '::') {
    at += 1
    while (isCastWord(tokens[at + 1])) at += 1
  }
  return at
}

/** Whether a `(` after `previous` groups an operand, rather than opening a call's arguments. */
function bracketGroups(previous: FoldToken | undefined): boolean {
  if (previous === undefined || previous.kind === 'operator') return true
  if (previous.kind === 'punct') return SQL_OPENERS.has(previous.text) || previous.text === ','
  return previous.kind === 'word' && (SQL_FOLD_LEADS.has(previous.text) || previous.text === 'not')
}

/** Whether a token touching a value folds it: a comparison operator, or a word of `words`. */
function foldsBy(token: FoldToken | undefined, words: ReadonlySet<string>): boolean {
  if (token?.kind === 'operator') return SQL_FOLD_OPERATORS.has(token.text)
  return token?.kind === 'word' && words.has(token.text)
}

/** Whether a token is the bracket `text`. */
function isPunct(token: FoldToken | undefined, text: string): boolean {
  return token?.kind === 'punct' && token.text === text
}

/** The index of the `)` or `]` that closes the bracket opened at `open`. */
function closingBracket(tokens: readonly FoldToken[], open: number): number {
  let depth = 0
  let at = open
  for (; at < tokens.length; at += 1) {
    const token = tokens[at] as FoldToken
    if (token.kind === 'punct' && SQL_OPENERS.has(token.text)) depth += 1
    if (token.kind === 'punct' && SQL_CLOSERS.has(token.text)) depth -= 1
    if (depth === 0) break
  }
  return at
}

/** Words that open a subquery as a bracket's first token: `(select …)`, `(with … select …)`. */
const SQL_SUBQUERY_WORDS: ReadonlySet<string> = new Set(['select', 'with'])

/**
 * The span of the nearest subquery holding the value span that starts at token `first`, and wider
 * than it: a `(` bracket opening with `select` or `with`, or one right after `exists`, taken with
 * the `exists` (so `exists (${tie})` holds the bracket round the value), or else the whole
 * template when it opens with `select` or `with` (``exists(sql`select …`)``). Undefined when no
 * subquery holds it.
 */
function enclosingSubquery(
  tokens: readonly FoldToken[],
  first: number,
): readonly [number, number] | undefined {
  let depth = 0
  for (let at = first; at >= 0; at -= 1) {
    const token = tokens[at] as FoldToken
    if (at < first && token.kind === 'punct' && SQL_CLOSERS.has(token.text)) depth += 1
    else if (token.kind === 'punct' && SQL_OPENERS.has(token.text)) {
      if (depth > 0) depth -= 1
      else {
        const next = tokens[at + 1]
        const previous = tokens[at - 1]
        const exists = previous?.kind === 'word' && previous.text === 'exists'
        const start = exists ? at - 1 : at
        const subquery = exists || (next?.kind === 'word' && SQL_SUBQUERY_WORDS.has(next.text))
        // The span's own bracket (`at === first`) is wider only taken with its `exists`.
        if (subquery && start < first) return [start, closingBracket(tokens, at)]
      }
    }
  }
  const [lead] = tokens
  return lead?.kind === 'word' && SQL_SUBQUERY_WORDS.has(lead.text)
    ? [0, tokens.length - 1]
    : undefined
}

/**
 * Whether a `sql` template's text folds its value `index` into a condition, judged only by what
 * touches that value (`sqlFoldTokens`): the value is taken with its `::` casts, a `not` before it
 * (which carries, as `not()` does) and brackets round it that are not a call's, and then the token
 * just before it must be a comparison operator or a fold lead (`SQL_FOLD_LEADS`: `and`, `where`,
 * `when`, …) or the token just after it a comparison operator or a fold trail (`SQL_FOLD_TRAILS`).
 * A fold inside a subquery (`exists (…)`, `(select …)`: `enclosingSubquery`) does not end there:
 * the subquery's own value is the bit then, judged the same way, as a local wrapper's result is.
 * A fold elsewhere in the template (another item of a call or `array[…]`, a subquery's `where`
 * beside it) does not fold it, and neither does `<<`, `=>`, `->` or an alias after `as`.
 */
function sqlValueFolds(texts: readonly string[], index: number): boolean {
  const tokens = sqlFoldTokens(texts)
  let first = tokens.findIndex((token) => token.kind === 'value' && token.value === index)
  if (first === -1) return false
  let last = first
  for (;;) {
    last = pastSqlCasts(tokens, last)
    const before = tokens[first - 1]
    const after = tokens[last + 1]
    if (before?.kind === 'word' && before.text === 'not') first -= 1
    else if (isPunct(before, '(') && isPunct(after, ')') && bracketGroups(tokens[first - 2])) {
      first -= 1
      last += 1
    } else if (!foldsBy(before, SQL_FOLD_LEADS) && !foldsBy(after, SQL_FOLD_TRAILS)) return false
    else {
      const subquery = enclosingSubquery(tokens, first)
      if (subquery === undefined) return true
      ;[first, last] = subquery
    }
  }
}

/** A callee with parentheses, `as`, `satisfies`, `<T>` casts, the non-null `!` and `(0, f)` peeled off. */
function peeledCallee(expression: ts.Expression): ts.Expression {
  let current = unwrapExpression(expression)
  while (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken)
    current = unwrapExpression(current.right)
  return current
}

/** drizzle-orm calls that hand back the bit of the one value they are given, as a subquery's `exists (…)` does. */
const SQL_CARRYING_CALLEES: ReadonlySet<string> = new Set(['not', 'exists', 'notExists'])

/** Whether `name`, called in `node`'s file, is drizzle-orm's: not bound there to anything else. */
function isDrizzleCallee(node: ts.Node, name: string): boolean {
  return !rebindsName(node.getSourceFile(), name, isDrizzleModule)
}

/**
 * drizzle-orm calls that hand back the one value they are given: `not(x)`, `exists(q)`,
 * `notExists(q)`, a lone `and(x)` or `or(x)`.
 */
function carriesItsArgument(call: ts.CallExpression): boolean {
  const callee = peeledCallee(call.expression)
  if (!ts.isIdentifier(callee)) return false
  const name = callee.text
  return (
    (SQL_CARRYING_CALLEES.has(name) ||
      ((name === 'and' || name === 'or') && call.arguments.length === 1)) &&
    isDrizzleCallee(call, name)
  )
}

/** The outermost call of the method chain `call` heads (`db.select().from(t).where(c).as('s')`). */
function outerQuery(call: ts.CallExpression): ts.Expression {
  let query: ts.Expression = call
  while (
    ts.isPropertyAccessExpression(query.parent) &&
    query.parent.expression === query &&
    ts.isCallExpression(query.parent.parent) &&
    query.parent.parent.expression === query.parent
  )
    query = query.parent.parent
  return query
}

/** Whether a query is run where it stands: returned, awaited or a statement, through casts. */
function standsAlone(query: ts.Node): boolean {
  const parent = pastCasts(query).parent
  return (
    ts.isReturnStatement(parent) || ts.isAwaitExpression(parent) || ts.isExpressionStatement(parent)
  )
}

/**
 * The query a condition holding `folded` filters, when that query is itself a value (a subquery:
 * `exists(db.select()…where(c))`, `.from(q.as('s'))`, a variable); undefined when it is run where
 * it stands (`standsAlone`) or `folded` is in no condition position at all (the search crosses
 * function bodies, which only carries more). A fold into a subquery's condition does not end the
 * carry: the subquery's own value is the bit then (#737).
 */
function subqueryOf(folded: ts.Node): ts.Expression | undefined {
  let child = folded
  for (let node = folded.parent; !ts.isSourceFile(node); node = node.parent) {
    if (ts.isCallExpression(node) && conditionArgument(node) === child) {
      const query = outerQuery(node)
      return standsAlone(query) ? undefined : query
    }
    child = node
  }
  return undefined
}

/**
 * The SQL condition builders drizzle-orm exports (`drizzle-orm/sql/expressions/conditions`, pinned
 * by a test): an argument of one is folded into a condition (#737). `not()` and a lone `and()` or
 * `or()` carry their argument instead (`carriesItsArgument`).
 */
const SQL_CONDITION_CALLEES: ReadonlySet<string> = new Set([
  'and',
  'arrayContained',
  'arrayContains',
  'arrayOverlaps',
  'between',
  'eq',
  'exists',
  'gt',
  'gte',
  'ilike',
  'inArray',
  'isNotNull',
  'isNull',
  'like',
  'lt',
  'lte',
  'ne',
  'not',
  'notBetween',
  'notExists',
  'notIlike',
  'notInArray',
  'notLike',
  'or',
])

/** drizzle query-builder methods whose argument at the given index is a condition: a where, a having, a join's `on`. */
const SQL_CONDITION_METHODS: ReadonlyMap<string, number> = new Map([
  ['where', 0],
  ['having', 0],
  ['innerJoin', 1],
  ['leftJoin', 1],
  ['rightJoin', 1],
  ['fullJoin', 1],
  ['innerJoinLateral', 1],
  ['leftJoinLateral', 1],
])

/** The argument a query-builder method call takes as a condition (`SQL_CONDITION_METHODS`), if any. */
function conditionArgument(call: ts.CallExpression): ts.Expression | undefined {
  const callee = peeledCallee(call.expression)
  if (!ts.isPropertyAccessExpression(callee)) return undefined
  const index = SQL_CONDITION_METHODS.get(callee.name.text)
  return index === undefined ? undefined : call.arguments[index]
}

/**
 * Whether `call` folds its `argument` into a condition: a drizzle condition builder by name
 * (`SQL_CONDITION_CALLEES`) or a condition position of a query-builder method
 * (`conditionArgument`). Any other callee, a `.orderBy()`, `max()` or `db.execute()`, does not.
 */
function foldsAsCondition(call: ts.CallExpression, argument: ts.Node): boolean {
  const callee = peeledCallee(call.expression)
  if (ts.isIdentifier(callee))
    return SQL_CONDITION_CALLEES.has(callee.text) && isDrizzleCallee(call, callee.text)
  return conditionArgument(call) === argument
}

/** The function a local binding declares (`function f`, `const f = (…) => …`), or undefined. */
function declaredFunction(binding: ts.Node): ts.FunctionLikeDeclaration | undefined {
  if (ts.isFunctionDeclaration(binding)) return binding.body === undefined ? undefined : binding
  if (!ts.isVariableDeclaration(binding) || binding.initializer === undefined) return undefined
  const value = unwrapExpression(binding.initializer)
  return isInlineFunction(value) ? value : undefined
}

/**
 * Whether the bit a local function is handed as `argument` of `call` stays folded inside it: the
 * name binds that one function (else this fails closed), and every use of the matching parameter
 * (plain: no rest, no destructuring) in its body and other parameters is held to `isFoldedBit`,
 * returning it whole included. A function that is not an arrow and names `arguments` anywhere
 * fails closed, as does a spread argument at or before `argument` (#770: a spread array's elements
 * land on parameters past the one checked). The call's own result is then held at the call site too.
 */
function parameterStaysFolded(
  call: ts.CallExpression,
  name: string,
  argument: ts.Node,
  bindings: ReadonlyMap<string, readonly ts.Node[]>,
  open: ReadonlySet<ts.Node>,
  foldsSpreads: boolean,
): boolean {
  const [binding, ...others] = bindings.get(name) ?? []
  const declared =
    binding === undefined || others.length > 0 ? undefined : declaredFunction(binding)
  if (declared === undefined || open.has(declared)) return false
  const index = call.arguments.findIndex((each) => each === argument)
  if (call.arguments.slice(0, index + 1).some(ts.isSpreadElement)) return false
  const parameter = declared.parameters[index]
  if (
    parameter === undefined ||
    parameter.dotDotDotToken !== undefined ||
    !ts.isIdentifier(parameter.name)
  )
    return false
  const own = parameter.name
  const inner = new Set([...open, declared])
  const readsArguments = !ts.isArrowFunction(declared)
  let folded = true
  const visit = (node: ts.Node): void => {
    if (!folded) return
    if (readsArguments && ts.isIdentifier(node) && node.text === 'arguments') folded = false
    else if (
      ts.isIdentifier(node) &&
      node.text === own.text &&
      node !== own &&
      !isNamePosition(node) &&
      !isFoldedBit(node, bindings, declared, inner, foldsSpreads)
    )
      folded = false
    ts.forEachChild(node, visit)
  }
  visit(declared)
  return folded
}

/**
 * Whether a guard's bit, from `start`, is folded into a condition (#737). The bit is carried past
 * cast wrappers (`isCastWrapper`), a plain `sql` template whose text does not fold it
 * (`sqlValueFolds`: ``sql`(${tie})::int` ``), a method called on it (`.mapWith(Boolean)`, `.as()`),
 * `not()`, `exists()`, a lone `and()` or `or()`, and a call of a function the file declares, by a
 * callee peeled of brackets, casts, `!` and commas (`(0, f)(tie)`), which is followed into
 * (`parameterStaysFolded`) and whose result is then carried on; an inline function called in place
 * fails closed. It is folded where it then stands as an argument a call folds into a condition
 * (`foldsAsCondition`: `and(writable, tie)`, `.where(tie)`, a join's `on`) or as a value that a
 * `sql` template's text folds (`${a} or ${tie}`, `sqlValueFolds`), unless that condition filters a
 * subquery (`subqueryOf`), whose value is then carried on instead; inside a followed function
 * (`owner`), returning it whole is allowed. With `foldsSpreads` (the held reads only, #770; the
 * walk keeps an array element a value), an array element is held to `spreadStaysFolded` (an array
 * spread into a call, directly or through one `const`). Anywhere else (an object property, so a
 * `.select({ … })` column or a row shape, a variable, another return, an array element, an
 * operand) it is a value of its own.
 */
function isFoldedBit(
  start: ts.Node,
  bindings: ReadonlyMap<string, readonly ts.Node[]>,
  owner?: ts.FunctionLikeDeclaration,
  open: ReadonlySet<ts.Node> = new Set(),
  foldsSpreads = false,
): boolean {
  let bit: ts.Node = start
  for (;;) {
    const parent = bit.parent
    let folds = false
    if (isCastWrapper(parent)) {
      bit = parent
    } else if (ts.isTemplateSpan(parent)) {
      const template = parent.parent
      const tagged = template.parent
      if (!ts.isTaggedTemplateExpression(tagged) || !ts.isIdentifier(tagged.tag)) return false
      if (tagged.tag.text !== 'sql') return false
      const texts = [template.head.text, ...template.templateSpans.map((s) => s.literal.text)]
      folds = sqlValueFolds(texts, template.templateSpans.indexOf(parent))
      if (!folds) bit = tagged
    } else if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === bit &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
    ) {
      bit = parent.parent
    } else if (ts.isCallExpression(parent) && parent.arguments.some((each) => each === bit)) {
      const callee = peeledCallee(parent.expression)
      if (isInlineFunction(callee)) return false
      const local = ts.isIdentifier(callee) && bindings.has(callee.text) ? callee.text : undefined
      if (
        local !== undefined &&
        !parameterStaysFolded(parent, local, bit, bindings, open, foldsSpreads)
      )
        return false
      folds = local === undefined && !carriesItsArgument(parent)
      if (folds && !foldsAsCondition(parent, bit)) return false
      if (!folds) bit = parent
    } else if (foldsSpreads && ts.isArrayLiteralExpression(parent)) {
      return spreadStaysFolded(parent, bindings, owner, open)
    } else
      return (
        owner !== undefined &&
        ((ts.isReturnStatement(parent) && enclosingFunction(parent) === owner) ||
          (ts.isArrowFunction(parent) && parent === owner && parent.body === bit))
      )
    if (folds) {
      const query = subqueryOf(bit)
      if (query === undefined) return true
      bit = query
    }
  }
}

/**
 * Whether a bit standing as an element of `array` stays folded (#770): the array, past cast
 * wrappers and the branches (not the test) of conditionals, is spread straight into a call's
 * arguments, or is the whole initializer of a `const` whose name the file binds once and uses
 * at least once, each use spread straight into a call's arguments. Each spread is then held to
 * `isFoldedBit`, so a spread into a local function fails closed (`parameterStaysFolded`). An
 * array reached again from its own spread fails closed too.
 */
function spreadStaysFolded(
  array: ts.ArrayLiteralExpression,
  bindings: ReadonlyMap<string, readonly ts.Node[]>,
  owner: ts.FunctionLikeDeclaration | undefined,
  open: ReadonlySet<ts.Node>,
): boolean {
  if (open.has(array)) return false
  const inner = new Set([...open, array])
  const spreadFolds = (node: ts.Node): boolean =>
    ts.isSpreadElement(node) &&
    ts.isCallExpression(node.parent) &&
    isFoldedBit(node, bindings, owner, inner, true)
  let held: ts.Node = array
  while (
    isCastWrapper(held.parent) ||
    (ts.isConditionalExpression(held.parent) && held.parent.condition !== held)
  )
    held = held.parent
  const holder = held.parent
  if (ts.isSpreadElement(holder)) return spreadFolds(holder)
  if (
    !ts.isVariableDeclaration(holder) ||
    holder.initializer !== held ||
    !ts.isIdentifier(holder.name) ||
    (holder.parent.flags & ts.NodeFlags.Const) === 0 ||
    bindings.get(holder.name.text)?.length !== 1
  )
    return false
  const name = holder.name
  const uses: ts.Identifier[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name.text && node !== name && !isNamePosition(node))
      uses.push(node)
    ts.forEachChild(node, visit)
  }
  visit(holder.getSourceFile())
  return uses.length > 0 && uses.every((use) => spreadFolds(use.parent))
}

/**
 * The 1-based line of the first call of the guard `functionName` whose bit is not folded
 * (`isFoldedBit`); a spread array counts as folding only when `foldsSpreads` (the held reads, #770).
 */
function unfoldedCallLine(
  source: string,
  file: string,
  functionName: string,
  foldsSpreads = false,
): number | undefined {
  const tree = parsed(source, file)
  const bindings = localBindings(tree)
  let line: number | undefined
  const visit = (node: ts.Node): void => {
    if (
      line === undefined &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === functionName &&
      !isFoldedBit(node, bindings, undefined, new Set(), foldsSpreads)
    )
      line = lineOf(tree, node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return line
}

/** A node's 1-based line. */
function lineOf(tree: ts.SourceFile, node: ts.Node): number {
  return tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
}

/** Whether an identifier is a use of the table's local name (not a member name or the import itself). */
function isTableUse(node: ts.Node, locals: ReadonlySet<string>): node is ts.Identifier {
  return (
    ts.isIdentifier(node) &&
    locals.has(node.text) &&
    !isNamePosition(node) &&
    !ts.isImportClause(node.parent)
  )
}

/**
 * The 1-based lines where the schema import of `table` in `source` is used outside the one
 * non-exported top-level function `functionName`. The function escapes when it is exported
 * (`export`, `export { f }`, `export default f`) or named anywhere other than as the callee of a
 * direct call (`const f = notGoalDoneEvent`, `.bind`), and then none of its references are inside.
 */
function escapingReferences(
  source: string,
  file: string,
  table: string,
  functionName: string,
): number[] {
  const { tree, locals, guard } = guardFile(source, file, table, functionName)
  const guardEscapes = escapeLine(tree, guard, functionName) !== undefined
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (isTableUse(node, locals) && node !== guard?.name) {
      const inside =
        guard !== undefined && !guardEscapes && node.pos >= guard.pos && node.end <= guard.end
      if (!inside) lines.push(lineOf(tree, node))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return lines
}

/**
 * The 1-based line where the top-level function `declaration` (named `functionName`) escapes: the
 * declaration when it carries `export` (`export default` too), else the first reference to the
 * name that is not the callee of a direct call (`export { f }`, `export default f`, `const g = f`,
 * `f.bind`, `{ f }`, `g(f)`); undefined when it does not escape.
 */
function escapeLine(
  tree: ts.SourceFile,
  declaration: ts.FunctionDeclaration | undefined,
  functionName: string,
): number | undefined {
  if (
    declaration !== undefined &&
    (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0
  )
    return lineOf(tree, declaration)
  let line: number | undefined
  const findEscape = (node: ts.Node): void => {
    if (
      line === undefined &&
      ts.isIdentifier(node) &&
      node.text === functionName &&
      node !== declaration?.name &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    )
      line = lineOf(tree, node)
    ts.forEachChild(node, findEscape)
  }
  findEscape(tree)
  return line
}

/** Where the top-level function `functionName` of a source escapes (see `escapeLine`). */
function functionEscapeLine(
  source: string,
  file: string,
  functionName: string,
): number | undefined {
  const tree = parsed(source, file)
  return escapeLine(tree, topLevelFunction(tree, functionName), functionName)
}

/** Whether a source binds `name` anywhere other than a value import from a module `fromModule` accepts. */
function rebindsName(
  tree: ts.SourceFile,
  name: string,
  fromModule: (specifier: string) => boolean,
): boolean {
  const rebinds = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent
      if (ts.isImportSpecifier(parent)) {
        const declaration = parent.parent.parent.parent
        const fromDrizzle =
          ts.isStringLiteral(declaration.moduleSpecifier) &&
          fromModule(declaration.moduleSpecifier.text) &&
          !parent.isTypeOnly &&
          !parent.parent.parent.isTypeOnly
        if (parent.name === node && !fromDrizzle) return true
      } else if (
        (ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent) ||
          ts.isBindingElement(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isImportClause(parent) ||
          ts.isNamespaceImport(parent) ||
          ts.isImportEqualsDeclaration(parent)) &&
        parent.name === node
      )
        return true
    }
    return ts.forEachChild(node, rebinds) ?? false
  }
  return rebinds(tree)
}

/**
 * The 1-based line where the guard `functionName` stops being one `return sql`...`` over the
 * table, or undefined when it is: its body is that single return, `sql` is drizzle-orm's (no
 * other binding of the name in the file), every use of the table inside the guard is a
 * template value `${goals}` or `${goals.column}`, and the SQL is its `pin`. No guard at all leaves
 * every use an escape.
 */
function guardShapeLine(
  source: string,
  file: string,
  table: string,
  functionName: string,
  pin: GuardPin,
): number | undefined {
  const { tree, locals, guard } = guardFile(source, file, table, functionName)
  if (guard?.name === undefined) return undefined
  const statements = guard.body?.statements ?? []
  const [statement] = statements
  const returned =
    statement !== undefined && ts.isReturnStatement(statement) ? statement.expression : undefined
  if (
    statement === undefined ||
    statements.length !== 1 ||
    returned === undefined ||
    !ts.isTaggedTemplateExpression(returned) ||
    !ts.isIdentifier(returned.tag) ||
    returned.tag.text !== 'sql'
  )
    return lineOf(tree, statement ?? guard.name)
  if (rebindsName(tree, 'sql', (specifier) => specifier === 'drizzle-orm'))
    return lineOf(tree, returned.tag)
  const template = returned.template
  const spans: readonly ts.Expression[] = ts.isTemplateExpression(template)
    ? template.templateSpans.map((span) => span.expression)
    : []
  let stray: ts.Node | undefined
  const visit = (node: ts.Node): void => {
    if (stray !== undefined) return
    if (isTableUse(node, locals)) {
      const column = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
      if (!spans.includes(node) && !(column && spans.includes(node.parent))) stray = node
    }
    ts.forEachChild(node, visit)
  }
  visit(guard)
  if (stray !== undefined) return lineOf(tree, stray)
  // The SQL itself is pinned to the guard's `pin`, case and runs of whitespace aside: its text,
  // and its five values in order.
  const texts = ts.isTemplateExpression(template)
    ? [template.head.text, ...template.templateSpans.map((span) => span.literal.text)]
    : [template.text]
  const parameters = guard.parameters.map((parameter) => parameter.name)
  const outer = schemaLocals(tree, file, pin.outer)
  const column = (span: ts.Expression | undefined, owners: ReadonlySet<string>, name: string) =>
    span !== undefined &&
    ts.isPropertyAccessExpression(span) &&
    ts.isIdentifier(span.expression) &&
    owners.has(span.expression.text) &&
    span.name.text === name
  const [tableSpan, tie, outerColumn, owner, userId] = spans
  const pinned =
    texts.length === pin.texts.length &&
    texts.every((text, index) => sqlWords(text) === pin.texts[index]) &&
    tableSpan !== undefined &&
    isTableUse(tableSpan, locals) &&
    column(tie, locals, pin.tie) &&
    column(outerColumn, outer, pin.outerColumn) &&
    column(owner, locals, 'userId') &&
    userId !== undefined &&
    ts.isIdentifier(userId) &&
    parameters.some((name) => ts.isIdentifier(name) && name.text === userId.text)
  if (!pinned) return lineOf(tree, returned)
  // Its one parameter is the user id: plain, with no default and no rest.
  const [parameter] = guard.parameters
  const plain =
    guard.parameters.length === 1 &&
    parameter?.dotDotDotToken === undefined &&
    parameter?.initializer === undefined
  return plain ? undefined : lineOf(tree, guard.name)
}

/**
 * Why a file's held goal reads (`HELD_GOAL_READS`) do not hold, or undefined when they do: the
 * walk's own checks, run on a file it does not reach, in the order the walk runs them.
 */
function heldGoalReadReason(source: string, file: string, held: HeldGoalReads): string | undefined {
  const { table, guard, caller, reader, readerArity, entries } = held
  const outsideReader = new Set(escapingReferences(source, file, table, reader))
  const escape = escapingReferences(source, file, table, guard).find((line) =>
    outsideReader.has(line),
  )
  if (escape !== undefined)
    return `${table} is referenced outside ${guard} and ${reader} at line ${escape}`
  const unpinned = unpinnedDeclaration(source, file, held)
  if (unpinned !== undefined) return unpinned
  const entryList = entries.join(' or ')
  const guardLine = pinnedCallLine(source, file, {
    callee: guard,
    callers: [caller],
    arity: 1,
    reads: isCallArgument,
  })
  if (guardLine !== undefined)
    return `${guard} may be called only in ${caller}, with that function's own user id parameter, at line ${guardLine}`
  const unfolded = unfoldedCallLine(source, file, guard, true)
  if (unfolded !== undefined)
    return `${guard} may only be folded into a condition, never be a value of its own, at line ${unfolded}`
  const escaped = functionEscapeLine(source, file, caller)
  if (escaped !== undefined)
    return `${caller} may not be exported, and may be named only as the callee of a direct call, at line ${escaped}`
  for (const [callee, arity] of [
    [caller, undefined],
    [reader, readerArity],
  ] as const) {
    const line = pinnedCallLine(source, file, {
      callee,
      callers: entries,
      arity,
      reads: isCallOrShorthandArgument,
    })
    if (line !== undefined)
      return `${callee} may be called only in ${entryList}, with that function's own user id parameter first, at line ${line}`
  }
  return undefined
}

/**
 * Why a held declaration is not as pinned, or undefined when each is: its tokens are the pin's
 * (`sourceTokens`), and every pinned import it names is a value import of that name, unrenamed,
 * from its module, with no other binding of the name in the file.
 */
function unpinnedDeclaration(
  source: string,
  file: string,
  held: HeldGoalReads,
): string | undefined {
  const tree = parsed(source, file)
  for (const [name, pinned] of held.declarations) {
    const declaration = topLevelFunction(tree, name)
    if (declaration === undefined) return `${name} is not declared as pinned`
    const tokens = sourceTokens(pinned)
    const exact =
      sourceTokens(declaration.getText(tree)).join(' ') === tokens.join(' ') &&
      [...held.imports].every(
        ([imported, module]) =>
          !tokens.includes(imported) || importsPinned(tree, file, imported, module),
      )
    if (!exact)
      return `${name} must be declared exactly as pinned, over its pinned imports, at line ${lineOf(tree, declaration)}`
  }
  return undefined
}

/** A source's tokens, trivia aside, with a trailing comma before a closing bracket dropped. */
function sourceTokens(text: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
  const tokens: string[] = []
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push(scanner.getTokenText())
  return tokens.filter(
    (token, index) => token !== ',' || !CLOSING_BRACKETS.has(tokens[index + 1] ?? ''),
  )
}
/** The tokens a trailing comma may stand before. */
const CLOSING_BRACKETS: ReadonlySet<string> = new Set([')', ']', '}'])

/**
 * Whether a parsed file binds `name` only by a value import of that very name, unrenamed, from
 * `module` (`drizzle-orm`, or a repo path its specifier resolves to), and nowhere else.
 */
function importsPinned(tree: ts.SourceFile, file: string, name: string, module: string): boolean {
  const accepts = (specifier: string): boolean =>
    isRepoSpecifier(specifier) ? resolveSpecifier(specifier, file) === module : specifier === module
  const imports = tree.statements.flatMap((statement) => {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
    const bindings = clause?.namedBindings
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      bindings === undefined ||
      !ts.isNamedImports(bindings)
    )
      return []
    const specifier = statement.moduleSpecifier.text
    return bindings.elements
      .filter((element) => element.name.text === name)
      .map((element) => ({ element, specifier, typeOnly: clause?.isTypeOnly === true }))
  })
  return (
    imports.length > 0 &&
    imports.every(
      ({ element, specifier, typeOnly }) =>
        accepts(specifier) &&
        !typeOnly &&
        !element.isTypeOnly &&
        (element.propertyName ?? element.name).text === name,
    ) &&
    !rebindsName(tree, name, accepts)
  )
}

/** SQL text as the guard pin compares it: lower case, every run of whitespace one space. */
function sqlWords(text: string): string {
  return text.replace(/\s+/g, ' ').toLowerCase()
}

/**
 * What a name or expression is to the relational scan: the `db` imported from `@/db`, its
 * `query`, the `@/db` namespace, or a `.query` on anything else (a parameter, a transaction).
 * `_query` (drizzle 1.0's name for the old relational API) counts as `query`.
 */
type RelationalKind = 'db' | 'query' | 'dbModule' | 'looseQuery'
/** The db module's repo path: `src/db/index.ts` hands drizzle the whole schema, so `db.query.<table>` reaches every table. */
const DB_PATH = 'src/db'
/** How a kind reads in a fail-closed reason. */
const RELATIONAL_LABEL: Readonly<Record<RelationalKind, string>> = {
  db: 'db',
  query: 'db.query',
  dbModule: 'the @/db namespace',
  looseQuery: 'a .query',
}
/** The kinds in the order a reason names them when a name holds several: the most tracked first. */
const KIND_PRECEDENCE: readonly RelationalKind[] = ['query', 'dbModule', 'db', 'looseQuery']
/** The members that are drizzle's relational API on any receiver. */
const QUERY_MEMBERS: ReadonlySet<string> = new Set(['query', '_query'])
/** drizzle's internals: `db._` holds the whole schema (`db._.fullSchema.goals`). */
const DRIZZLE_INTERNALS: ReadonlySet<string> = new Set(['_', 'fullSchema'])
/** drizzle's internals on a tracked db: its `session` keeps the schema (`db.session.schema`). */
const DB_INTERNALS: ReadonlySet<string> = new Set(['session'])
/**
 * Names that reach a value's class or prototype, on any receiver (a member, a literal element
 * access or a destructured key): with a schema table's class, a module could build a goal table
 * under a local name (`new (events.constructor as …)('goals', undefined, 'goals')`). Walked files
 * name `constructor` only as class constructors, which are declarations, not reads.
 */
const PROTOTYPE_REACHES: ReadonlySet<string> = new Set([
  'constructor',
  '__proto__',
  'getPrototypeOf',
  '__lookupGetter__',
])
/** Keys a reflective read (`Reflect.get(db, 'query')`, `Reflect.get(tx.query, 'goals')`) may not name. */
const REFLECTIVE_KEYS: ReadonlySet<string> = new Set([
  ...QUERY_MEMBERS,
  ...DRIZZLE_INTERNALS,
  ...GOAL_TABLES,
  ...PROTOTYPE_REACHES,
  // #720 review: the globals and descriptor reads themselves, so no key picks one by a name.
  'Reflect',
  'Object',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
])
/** The kinds of drizzle()'s result in the db module. */
const DB_KINDS: ReadonlySet<RelationalKind> = new Set(['db'])
/** `Reflect` and `Object` calls that read one property by a key argument. */
const REFLECTIVE_READS: ReadonlySet<string> = new Set([
  'Reflect.get',
  'Reflect.getOwnPropertyDescriptor',
  'Object.getOwnPropertyDescriptor',
])
/** `Reflect` and `Object` reads that may be named only as a direct callee, never held or passed on. */
const DIRECT_ONLY_READS: ReadonlySet<string> = new Set([
  ...REFLECTIVE_READS,
  'Object.getOwnPropertyDescriptors',
  'Object.create',
  'Object.setPrototypeOf',
  'Reflect.setPrototypeOf',
])
/**
 * Calls that make a value another's prototype, by the index of the prototype argument: with a
 * schema table as the prototype, an object is a clone of it under its own name (#720 review).
 */
const PROTOTYPE_SETTERS: ReadonlyMap<string, number> = new Map([
  ['Object.create', 0],
  ['Object.setPrototypeOf', 1],
  ['Reflect.setPrototypeOf', 1],
])
/** The globals named only as `<global>.<method>` or a literal `<global>['<method>']`. */
const REFLECTIVE_GLOBALS: ReadonlySet<string> = new Set(['Reflect', 'Object'])
/** Descriptor reads, held only off `Reflect` or `Object` themselves and only as a direct callee. */
const DESCRIPTOR_READS: ReadonlySet<string> = new Set([
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
])
/** `Reflect` calls that run a function or constructor on built arguments: what they read is opaque. */
const REFLECTIVE_INVOKES: ReadonlySet<string> = new Set(['Reflect.apply', 'Reflect.construct'])
/** The global named only as `Reflect.<method>` (or a literal `Reflect['<method>']`). */
const REFLECT = 'Reflect'
/** No kind: an untracked name or expression. */
const NO_KINDS: ReadonlySet<RelationalKind> = new Set()
/** Relational findings by source text, like the load scan. */
const RELATIONAL_CACHE = new Map<string, readonly string[]>()

/** The name an element access or computed key spells when it is a string or number literal. */
function literalKey(expression: ts.Expression): string | undefined {
  const bare = unwrapExpression(expression)
  return ts.isStringLiteralLike(bare) || ts.isNumericLiteral(bare) ? bare.text : undefined
}

/** The name a property key spells, or undefined when it is computed. */
function keyText(key: ts.Node): string | undefined {
  if (ts.isComputedPropertyName(key)) return literalKey(key.expression)
  return ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNumericLiteral(key)
    ? key.text
    : undefined
}

/** The property a destructuring element takes, or undefined when its key is computed. */
function bindingKey(element: ts.BindingElement): string | undefined {
  return keyText(element.propertyName ?? element.name)
}

/** A destructure: a declaration's binding pattern, or an object literal an assignment writes to. */
type DestructurePattern = ts.ObjectBindingPattern | ts.ObjectLiteralExpression

/** One element of a destructure: its node, whether it is a rest, its key, and what it writes. */
interface PatternElement {
  readonly at: ts.Node
  readonly rest: boolean
  readonly key: string | undefined
  readonly target: ts.Node
}

/** Whether a node is an assignment (`a = b`), not a compound one. */
function isAssignment(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
}

/** The elements of a destructure, a declaration's (`const { a: b } = o`) or an assignment's (`({ a: b = 1 } = o)`). */
function patternElements(pattern: DestructurePattern): PatternElement[] {
  if (ts.isObjectBindingPattern(pattern))
    return pattern.elements.map((element) => ({
      at: element,
      rest: element.dotDotDotToken !== undefined,
      key: bindingKey(element),
      target: element.name,
    }))
  return pattern.properties.map((property): PatternElement => {
    if (ts.isShorthandPropertyAssignment(property))
      return { at: property, rest: false, key: property.name.text, target: property.name }
    if (ts.isSpreadAssignment(property))
      return { at: property, rest: true, key: undefined, target: property.expression }
    if (!ts.isPropertyAssignment(property))
      return { at: property, rest: false, key: keyText(property.name), target: property }
    const value = property.initializer
    const written = isAssignment(value) ? value.left : value
    return {
      at: property,
      rest: false,
      key: keyText(property.name),
      target: unwrapExpression(written),
    }
  })
}

/**
 * Whether an expression is written by a destructuring assignment: the left of `=`, a for-of or
 * for-in head, or inside an array or object that is one.
 */
function isDestructuringTarget(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent))
    return isDestructuringTarget(parent)
  if (ts.isPropertyAssignment(parent))
    return parent.initializer === node && isDestructuringTarget(parent.parent)
  if (isAssignment(parent)) return parent.left === node
  return (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === node
}

/** The key node of a member access, and the name it reads (undefined when computed). */
interface MemberKey {
  readonly key: ts.Node
  readonly name: string | undefined
}

/** The member an access reads: `.name`, or a literal `[key]`. */
function memberName(access: ts.PropertyAccessExpression | ts.ElementAccessExpression): MemberKey {
  return ts.isPropertyAccessExpression(access)
    ? { key: access.name, name: access.name.text }
    : { key: access.argumentExpression, name: literalKey(access.argumentExpression) }
}

/** The kind of `receiver.name`: `db` of the namespace is the db, and any `.query` is a query. */
function memberKind(receiver: RelationalKind | null, name: string): RelationalKind | null {
  if (receiver === 'dbModule' && name === 'db') return 'db'
  if (QUERY_MEMBERS.has(name)) return receiver === 'db' ? 'query' : 'looseQuery'
  return null
}

/** The kinds of `receiver.name` over every kind the receiver may hold (none: an untracked one). */
function memberKinds(
  receivers: ReadonlySet<RelationalKind>,
  name: string,
): ReadonlySet<RelationalKind> {
  const kinds = new Set<RelationalKind>()
  for (const receiver of receivers.size === 0 ? [null] : receivers) {
    const kind = memberKind(receiver, name)
    if (kind !== null) kinds.add(kind)
  }
  return kinds
}

/** The kind a reason names among several: the first of `KIND_PRECEDENCE` held. */
function leadKind(kinds: ReadonlySet<RelationalKind>): RelationalKind | undefined {
  return KIND_PRECEDENCE.find((kind) => kinds.has(kind))
}

/** Whether a set of kinds may hold a relational query (`db.query`, or a `.query` on anything). */
function holdsQuery(kinds: ReadonlySet<RelationalKind>): boolean {
  return kinds.has('query') || kinds.has('looseQuery')
}

/** What a destructure takes apart: a declaration's initializer or an assignment's right side. */
function patternSource(pattern: DestructurePattern): ts.Expression | undefined {
  const parent = pattern.parent
  if (ts.isVariableDeclaration(parent)) return parent.initializer
  return isAssignment(parent) && parent.left === pattern ? parent.right : undefined
}

/** Whether an expression is an element access by a non-literal key (`tx[k]`). */
function isComputedAccess(expression: ts.Expression): expression is ts.ElementAccessExpression {
  return (
    ts.isElementAccessExpression(expression) &&
    literalKey(expression.argumentExpression) === undefined
  )
}

/**
 * Every name a file binds, defaults or assigns to a reflective key string anywhere
 * (`const k = 'query'`, `(k = 'query') =>`, `k = '_query'`), with that key. Scopes are not told
 * apart, so any binding of the name counts.
 */
function reflectiveKeyNames(tree: ts.SourceFile): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  const visit = (node: ts.Node): void => {
    const [target, value] =
      ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)
        ? [node.name, node.initializer]
        : ts.isBinaryExpression(node) &&
            node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ? [node.left, node.right]
          : [undefined, undefined]
    const key = value === undefined ? undefined : literalKey(value)
    if (
      target !== undefined &&
      ts.isIdentifier(target) &&
      key !== undefined &&
      REFLECTIVE_KEYS.has(key)
    )
      names.set(target.text, key)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return names
}

/**
 * Why a name read off any receiver or destructured cannot be followed: a prototype reach,
 * `Reflect` itself (`globalThis.Reflect`) or a descriptor read held other than as a direct call.
 */
function namedReach(name: string): string | undefined {
  if (PROTOTYPE_REACHES.has(name)) return `a class or prototype reach through ${name}`
  if (REFLECTIVE_GLOBALS.has(name)) return `${name} used as a value`
  return DESCRIPTOR_READS.has(name) ? `${name} named other than as a direct callee` : undefined
}

/** A member read off `Reflect` or `Object` as `Owner.member` (`.member` or a literal `['member']`). */
function reflectiveMember(
  access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  const receiver = unwrapExpression(access.expression)
  const { name } = memberName(access)
  return name !== undefined &&
    ts.isIdentifier(receiver) &&
    (receiver.text === REFLECT || receiver.text === 'Object')
    ? `${receiver.text}.${name}`
    : undefined
}

/** Whether an identifier only declares a name (a binding, a parameter, an import) rather than using one. */
function declaresName(node: ts.Identifier): boolean {
  const parent = node.parent
  if (ts.isShorthandPropertyAssignment(parent)) return false
  if (ts.isExportSpecifier(parent)) return parent.parent.parent.moduleSpecifier !== undefined
  const named = parent as ts.Node & { readonly name?: ts.Node; readonly propertyName?: ts.Node }
  return named.name === node || named.propertyName === node || ts.isQualifiedName(parent)
}

/**
 * Why a source reads a goal table through drizzle's relational API (`db.query.<table>`), each
 * reason with its line: a member or literal element access, a destructure, or the same through an
 * alias of `db`, of `db.query` or of the `@/db` namespace. A `.query` (or `._query`) on any other
 * receiver is caught by name. A tracked `db.query` or namespace handed on as a value, `db` handed
 * to `Reflect` or `Object`, a computed key or a rest element on any `.query`, a computed key on any
 * tracked name, drizzle's internals (`_`, `fullSchema`), a reflective read of those keys or by a
 * computed key, `Reflect` or a reflective read named other than as a direct call, `Reflect.apply`
 * and `Reflect.construct`, a computed key whose name the file binds to a reflective key, a goal
 * table read off a computed key, and a dynamic load or re-export of `@/db` fail closed. Names are
 * keyed file-wide with every kind any binding gives them, so a shadowed or re-bound name is judged
 * by its worst.
 */
function relationalGoalReads(source: string, file: string): readonly string[] {
  const cacheKey = `${scriptKindOf(file)}:${file}:${source}`
  const cached = RELATIONAL_CACHE.get(cacheKey)
  if (cached !== undefined) return cached
  const tree = parsed(source, file)
  const fromDb = (specifier: ts.Expression | undefined): boolean =>
    specifier !== undefined &&
    ts.isStringLiteralLike(specifier) &&
    isRepoSpecifier(specifier.text) &&
    resolveSpecifier(specifier.text, file) === DB_PATH
  // Every kind each name is bound to anywhere in the file: scopes are not told apart.
  const locals = new Map<string, Set<RelationalKind>>()
  const bind = (name: string, kind: RelationalKind): boolean => {
    const kinds = locals.get(name) ?? new Set<RelationalKind>()
    if (kinds.has(kind)) return false
    locals.set(name, kinds.add(kind))
    return true
  }
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !fromDb(statement.moduleSpecifier)) continue
    const clause = statement.importClause
    const bindings = clause?.isTypeOnly === false ? clause.namedBindings : undefined
    if (bindings !== undefined && ts.isNamespaceImport(bindings))
      bind(bindings.name.text, 'dbModule')
    else if (bindings !== undefined)
      for (const element of bindings.elements)
        if (!element.isTypeOnly && (element.propertyName ?? element.name).text === 'db')
          bind(element.name.text, 'db')
  }
  const kindsOf = (expression: ts.Expression): ReadonlySet<RelationalKind> => {
    const bare = unwrapExpression(expression)
    if (ts.isIdentifier(bare)) return locals.get(bare.text) ?? NO_KINDS
    // The db module's own drizzle() result is the db, so it cannot hand out its .query either.
    if (ts.isCallExpression(bare))
      return file === SCHEMA_NAMESPACE_FILE && calleeName(bare.expression) === 'drizzle'
        ? DB_KINDS
        : NO_KINDS
    if (!ts.isPropertyAccessExpression(bare) && !ts.isElementAccessExpression(bare)) return NO_KINDS
    const { name } = memberName(bare)
    return name === undefined ? NO_KINDS : memberKinds(kindsOf(bare.expression), name)
  }
  interface Finding {
    readonly at: ts.Node
    readonly reason: string
  }
  interface PatternEffects {
    readonly aliases: ReadonlyArray<readonly [string, RelationalKind]>
    readonly findings: readonly Finding[]
    /** The names the destructure writes, so they are not read as uses of what they held before. */
    readonly targets: readonly ts.Identifier[]
  }
  const patternEffects = (
    pattern: DestructurePattern,
    kinds: ReadonlySet<RelationalKind>,
  ): PatternEffects => {
    const aliases: Array<readonly [string, RelationalKind]> = []
    const findings: Finding[] = []
    const targets: ts.Identifier[] = []
    const lead = leadKind(kinds)
    for (const { at, rest, key, target } of patternElements(pattern)) {
      if (ts.isIdentifier(target)) targets.push(target)
      if (rest) {
        // The rest of db (or of the namespace) still holds `query`; the rest of any .query is opaque.
        const opaque = kinds.has('query') ? 'query' : kinds.has('looseQuery') ? 'looseQuery' : null
        if (opaque !== null)
          findings.push({
            at,
            reason: `cannot follow a rest element taken from ${RELATIONAL_LABEL[opaque]}`,
          })
        else if (ts.isIdentifier(target))
          for (const kind of kinds) aliases.push([target.text, kind])
        continue
      }
      if (key === undefined) {
        if (lead !== undefined)
          findings.push({ at, reason: `cannot follow a computed key on ${RELATIONAL_LABEL[lead]}` })
      } else {
        if (holdsQuery(kinds) && GOAL_TABLES.has(key))
          findings.push({ at, reason: `reads ${key} through db.query` })
        // A declaration's internals are caught by the visit on any binding element.
        const internal =
          (DRIZZLE_INTERNALS.has(key) && !ts.isBindingElement(at)) ||
          (kinds.has('db') && DB_INTERNALS.has(key))
        if (internal) findings.push({ at, reason: `cannot follow drizzle's internal ${key}` })
        const reach = namedReach(key)
        if (reach !== undefined && !ts.isBindingElement(at))
          findings.push({ at, reason: `cannot follow ${reach}` })
      }
      // An untracked key is still followed into a nested destructure, where `query` is caught by name.
      const child = key === undefined ? NO_KINDS : memberKinds(kinds, key)
      const passed = leadKind(new Set([...child].filter((kind) => kind !== 'looseQuery')))
      if (ts.isIdentifier(target)) for (const kind of child) aliases.push([target.text, kind])
      else if (ts.isObjectBindingPattern(target) || ts.isObjectLiteralExpression(target)) {
        const nested = patternEffects(target, child)
        aliases.push(...nested.aliases)
        findings.push(...nested.findings)
        targets.push(...nested.targets)
      } else if (passed !== undefined)
        findings.push({
          at,
          reason: `cannot follow ${RELATIONAL_LABEL[passed]} passed on as a value`,
        })
    }
    return { aliases, findings, targets }
  }
  const patternKinds = (pattern: DestructurePattern): ReadonlySet<RelationalKind> => {
    const source = patternSource(pattern)
    return source === undefined ? NO_KINDS : kindsOf(source)
  }
  // Every destructure not nested in another object destructure (which reaches it itself): under an
  // array pattern or a for-of head it is followed with no kinds, so `query` is caught by name.
  const isTopPattern = (node: ts.Node): node is DestructurePattern =>
    (ts.isObjectBindingPattern(node) &&
      !(ts.isBindingElement(node.parent) && ts.isObjectBindingPattern(node.parent.parent))) ||
    (ts.isObjectLiteralExpression(node) &&
      !ts.isPropertyAssignment(node.parent) &&
      isDestructuringTarget(node))
  /** Names written by a destructuring assignment: they are not uses. */
  const writes = new Set<ts.Node>()
  // Aliases first, to a fixed point, so a use above its alias's declaration still resolves.
  const collect = (node: ts.Node): boolean => {
    let grew = false
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      for (const kind of kindsOf(node.initializer)) if (bind(node.name.text, kind)) grew = true
    } else if (isTopPattern(node)) {
      for (const [name, kind] of patternEffects(node, patternKinds(node)).aliases)
        if (bind(name, kind)) grew = true
    }
    ts.forEachChild(node, (child) => {
      if (collect(child)) grew = true
    })
    return grew
  }
  let grew = collect(tree)
  while (grew) grew = collect(tree)
  const keyConstants = reflectiveKeyNames(tree)
  const findings: Finding[] = []
  const fail = (at: ts.Node, reason: string): void => {
    findings.push({ at, reason: `cannot follow ${reason}` })
  }
  const isWrapper = (
    node: ts.Node,
  ): node is ts.Expression & { readonly expression: ts.Expression } =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  /** `Reflect.get`-style callee as `Owner.member`, when the call is on `Reflect` or `Object`. */
  const reflectiveCallee = (call: ts.CallExpression): string | undefined => {
    const callee = unwrapExpression(call.expression)
    return ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
      ? reflectiveMember(callee)
      : undefined
  }
  /** The outermost of a node's wrappers (parentheses, casts, `!`), so its real parent is next. */
  const outermost = (node: ts.Expression): ts.Expression => {
    let outer = node
    while (isWrapper(outer.parent) && outer.parent.expression === outer) outer = outer.parent
    return outer
  }
  /** Whether an expression is the callee of a call, past its wrappers: `Reflect.get(…)`. */
  const isDirectCallee = (node: ts.Expression): boolean => {
    const outer = outermost(node)
    return ts.isCallExpression(outer.parent) && outer.parent.expression === outer
  }
  /** `Reflect` is used only as the receiver of a named member: `Reflect.get`, `Reflect['get']`. */
  const isReflectMember = (node: ts.Identifier): boolean => {
    const outer = outermost(node)
    const parent = outer.parent
    return (
      (ts.isPropertyAccessExpression(parent) && parent.expression === outer) ||
      (ts.isElementAccessExpression(parent) &&
        parent.expression === outer &&
        literalKey(parent.argumentExpression) !== undefined)
    )
  }
  /** The goal tables a destructure takes straight off a computed access (`const { goals } = tx[k]`). */
  const computedSourceReads = (pattern: DestructurePattern): readonly Finding[] => {
    const source = patternSource(pattern)
    if (source === undefined || !isComputedAccess(unwrapExpression(source))) return []
    return patternElements(pattern).flatMap(({ at, key }) =>
      key !== undefined && GOAL_TABLES.has(key)
        ? [{ at, reason: `cannot follow a goal table read off a computed key (${key})` }]
        : [],
    )
  }
  /** Why a member read cannot be followed: a reflective invoke, a held reflective read, or a reach. */
  const memberReach = (
    access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    name: string,
  ): string | undefined => {
    const qualified = reflectiveMember(access)
    if (qualified !== undefined && REFLECTIVE_INVOKES.has(qualified))
      return `a reflective call through ${qualified}`
    if (qualified !== undefined && DIRECT_ONLY_READS.has(qualified))
      return isDirectCallee(access) ? undefined : `${qualified} named other than as a direct callee`
    return namedReach(name)
  }
  /** A computed key in a destructure: a binding element's, or an assignment pattern's property's. */
  const isDestructuredKey = (name: ts.ComputedPropertyName): boolean =>
    ts.isBindingElement(name.parent) ||
    (ts.isPropertyAssignment(name.parent) && isDestructuringTarget(name.parent.parent))
  /** A computed key (`tx[k]`, `{ [k]: q } = tx`) that resolves file-wide to a reflective key. */
  const resolvedKey = (expression: ts.Expression): string | undefined => {
    const bare = unwrapExpression(expression)
    return ts.isIdentifier(bare) ? keyConstants.get(bare.text) : undefined
  }
  const classifyUse = (node: ts.Expression, kinds: ReadonlySet<RelationalKind>): void => {
    let outer: ts.Expression = node
    while (isWrapper(outer.parent) && outer.parent.expression === outer) outer = outer.parent
    const parent = outer.parent
    const lead = leadKind(kinds) as RelationalKind
    if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === outer
    ) {
      const { key, name } = memberName(parent)
      if (name === undefined) fail(key, `a computed key on ${RELATIONAL_LABEL[lead]}`)
      else if (holdsQuery(kinds) && GOAL_TABLES.has(name))
        findings.push({ at: key, reason: `reads ${name} through db.query` })
      else if (kinds.has('db') && DB_INTERNALS.has(name)) fail(key, `drizzle's internal ${name}`)
      return
    }
    const passed = kinds.has('query') ? 'query' : kinds.has('dbModule') ? 'dbModule' : null
    if (passed === null) {
      // A db handed on is followed where it lands (`.query` is caught on any receiver), unless a
      // reflective call takes it apart.
      const call = parent
      if (
        kinds.has('db') &&
        ts.isCallExpression(call) &&
        call.arguments.includes(outer) &&
        reflectiveCallee(call) !== undefined
      )
        fail(outer, 'db passed to a reflective call')
      return
    }
    // A local alias (`const q = db.query`) or object destructure is tracked; anything else is opaque.
    const local =
      ts.isVariableDeclaration(parent) &&
      parent.initializer === outer &&
      !ts.isArrayBindingPattern(parent.name) &&
      (ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export) === 0
    if (!local) fail(outer, `${RELATIONAL_LABEL[passed]} passed on as a value`)
  }
  const visit = (node: ts.Node): void => {
    if (isTopPattern(node)) {
      const effects = patternEffects(node, patternKinds(node))
      findings.push(...effects.findings, ...computedSourceReads(node))
      for (const target of effects.targets) writes.add(target)
    }
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      node.dotDotDotToken === undefined
    ) {
      const key = bindingKey(node)
      if (key !== undefined && DRIZZLE_INTERNALS.has(key)) fail(node, `drizzle's internal ${key}`)
      const reach = key === undefined ? undefined : namedReach(key)
      if (reach !== undefined) fail(node, reach)
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const { key, name } = memberName(node)
      if (name !== undefined && DRIZZLE_INTERNALS.has(name)) fail(key, `drizzle's internal ${name}`)
      const reach = name === undefined ? undefined : memberReach(node, name)
      if (reach !== undefined) fail(key, reach)
      // An untracked receiver's computed key is opaque unless it resolves to a reflective key.
      const resolved =
        ts.isElementAccessExpression(node) && kindsOf(node.expression).size === 0
          ? resolvedKey(node.argumentExpression)
          : undefined
      if (resolved !== undefined) fail(key, `a computed key resolving to ${resolved}`)
      if (
        name !== undefined &&
        GOAL_TABLES.has(name) &&
        isComputedAccess(unwrapExpression(node.expression))
      )
        fail(key, `a goal table read off a computed key (${name})`)
    } else if (ts.isComputedPropertyName(node) && isDestructuredKey(node)) {
      const resolved = resolvedKey(node.expression)
      if (resolved !== undefined) fail(node, `a computed key resolving to ${resolved}`)
    } else if (
      ts.isIdentifier(node) &&
      REFLECTIVE_GLOBALS.has(node.text) &&
      !declaresName(node) &&
      !ts.isPartOfTypeNode(node) &&
      ts.findAncestor(node, ts.isTypeQueryNode) === undefined &&
      !isReflectMember(node) &&
      // `Object(x)` returns x itself (or a wrapper), so a direct call reaches nothing new.
      !(node.text === 'Object' && isDirectCallee(node))
    )
      fail(node, `${node.text} used as a value`)
    else if (
      ts.isPropertyAssignment(node) &&
      keyText(node.name) === '__proto__' &&
      !isDestructuringTarget(node.parent) &&
      unwrapExpression(node.initializer).kind !== ts.SyntaxKind.NullKeyword
    )
      fail(node, 'a prototype clone through __proto__')
    else if (ts.isCallExpression(node)) {
      const [argument, keyArgument] = node.arguments
      if (isLoadCall(node) && argument !== undefined && fromDb(unwrapExpression(argument)))
        fail(node, 'a dynamic load of @/db')
      const setter = reflectiveCallee(node) ?? ''
      const prototype = node.arguments[PROTOTYPE_SETTERS.get(setter) ?? node.arguments.length]
      if (
        PROTOTYPE_SETTERS.has(setter) &&
        (prototype === undefined || unwrapExpression(prototype).kind !== ts.SyntaxKind.NullKeyword)
      )
        fail(node, `a prototype clone through ${setter}`)
      if (REFLECTIVE_READS.has(reflectiveCallee(node) ?? '')) {
        const key = keyArgument === undefined ? undefined : literalKey(keyArgument)
        if (key === undefined) fail(node, 'a reflective read of a computed key')
        else if (REFLECTIVE_KEYS.has(key)) fail(node, `a reflective read of ${key}`)
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      fromDb(node.moduleReference.expression)
    )
      fail(node, 'a dynamic load of @/db')
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && fromDb(node.moduleSpecifier)) {
      const clause = node.exportClause
      const passesDb =
        clause === undefined ||
        ts.isNamespaceExport(clause) ||
        clause.elements.some(
          (element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === 'db',
        )
      if (passesDb) fail(node, 'a re-export of @/db')
    }
    const expression =
      (ts.isIdentifier(node) &&
        !declaresName(node) &&
        !writes.has(node) &&
        !ts.isPartOfTypeNode(node)) ||
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    const kinds = expression ? kindsOf(node as ts.Expression) : NO_KINDS
    if (kinds.size > 0) classifyUse(node as ts.Expression, kinds)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const reasons = findings
    .sort((a, b) => a.at.getStart(tree) - b.at.getStart(tree))
    .map(({ at, reason }) => `${reason} at line ${lineOf(tree, at)}`)
  RELATIONAL_CACHE.set(cacheKey, reasons)
  return reasons
}

/**
 * Why a module reaches goal data through the modules it value-imports or value-re-exports,
 * followed transitively (`@/` and relative specifiers; types and packages are not followed),
 * or null. Every file on a chain is checked for goal-module reaches, for goal-table value
 * imports or re-exports from the schema and for relational reads (`db.query.<goal table>`); a
 * repo specifier that resolves to no file is a failure. Each file is walked once.
 * `read` returns a repo path's source, or undefined when no such file exists.
 * `stopAt` maps a sanctioned reader to the one importer that may skip it; `allowedTables` names the
 * one goal-table import (not re-export) a file may hold.
 */
function transitiveGoalReach(
  entry: string,
  entrySource: string,
  read: (file: string) => string | undefined,
  stopAt: ReadonlyMap<string, ReadonlySet<string>> = TRANSITIVE_STOP_AT,
  allowedTables: ReadonlyMap<
    string,
    ReadonlyMap<string, GuardAllowance>
  > = TRANSITIVE_ALLOWED_TABLES,
): string | null {
  const seen = new Set<string>([entry])
  const queue: WalkNode[] = [{ file: entry, source: entrySource, chain: [entry] }]
  while (queue.length > 0) {
    const { file, source, chain } = queue.shift() as WalkNode
    const tables = valueGoalTables(source, file)
      .filter((use) => !isAllowedUse(use, file, allowedTables))
      .map((use) => use.name)
    if (tables.length > 0)
      return `${chain.join(' -> ')} (imports or re-exports ${tables.join(', ')} from @/db/schema)`
    const { specifiers, unfollowable } = valueSpecifiers(source, file)
    if (unfollowable.length > 0)
      return `${chain.join(' -> ')} (cannot follow ${unfollowable[0] as string})`
    const [relational] = relationalGoalReads(source, file)
    if (relational !== undefined) return `${chain.join(' -> ')} (${relational})`
    const rawNames = isSchemaFile(file) ? undefined : rawGoalTableNames(source, file)
    const [raw] = rawNames?.named ?? []
    if (raw !== undefined) return `${chain.join(' -> ')} (${raw})`
    const dialect = isSchemaFile(file) ? undefined : foreignDialectLoad(source, file)
    if (dialect !== undefined)
      return `${chain.join(' -> ')} (loads ${dialect}, a drizzle dialect other than pg-core)`
    const [constructorLine] = isSchemaFile(file) ? [] : tableConstructorLines(source, file)
    if (constructorLine !== undefined)
      return `${chain.join(' -> ')} (takes a drizzle table constructor at line ${constructorLine})`
    const [namespaceLine] =
      file === SCHEMA_NAMESPACE_FILE ? schemaNamespaceEscapes(source, file) : []
    if (namespaceLine !== undefined)
      return `${chain.join(' -> ')} (the schema namespace is referenced outside drizzle() at line ${namespaceLine})`
    const [bare] = rawNames?.bare ?? []
    if (bare !== undefined) return `${chain.join(' -> ')} (${bare})`
    for (const [table, allowance] of allowedTables.get(file) ?? []) {
      const { guard, caller, entries, pin } = allowance
      const [line] = escapingReferences(source, file, table, guard)
      if (line !== undefined)
        return `${chain.join(' -> ')} (${table} is referenced outside ${guard} at line ${line})`
      const shapeLine = guardShapeLine(source, file, table, guard, pin)
      if (shapeLine !== undefined)
        return `${chain.join(' -> ')} (${guard} must only return a drizzle sql template naming ${table} or its columns, at line ${shapeLine})`
      const callLine = pinnedCallLine(source, file, guardPin(allowance))
      if (callLine !== undefined)
        return `${chain.join(' -> ')} (${guard} may be called only in ${caller}, with that function's own user id parameter, at line ${callLine})`
      const foldLine = unfoldedCallLine(source, file, guard)
      if (foldLine !== undefined)
        return `${chain.join(' -> ')} (${guard} may only be folded into a condition, never be a value of its own, at line ${foldLine})`
      const callerLine = functionEscapeLine(source, file, caller)
      if (callerLine !== undefined)
        return `${chain.join(' -> ')} (${caller} may not be exported, and may be named only as the callee of a direct call, at line ${callerLine})`
      const entryLine = pinnedCallLine(source, file, entryPin(allowance))
      if (entryLine !== undefined)
        return `${chain.join(' -> ')} (${caller} may be called only in ${entries.join(' or ')}, with that function's own user id parameter first, at line ${entryLine})`
    }
    for (const specifier of specifiers) {
      if (!isRepoSpecifier(specifier)) continue
      const base = resolveSpecifier(specifier, file)
      const directoryOnly = specifier === '.' || specifier === '..' || specifier.endsWith('/')
      const next = FILE_SUFFIXES.filter((suffix) => !directoryOnly || suffix.startsWith('/index'))
        .map((suffix) => `${base}${suffix}`)
        .find((candidate) => read(candidate) !== undefined)
      if (next !== undefined && stopAt.get(next)?.has(file) === true) continue
      if (GOAL_MODULE_PATHS.has(base)) return `${[...chain, base].join(' -> ')} (goal module)`
      if (next === undefined && ASSET_SPECIFIER.test(specifier)) continue
      if (next === undefined) return `${file} imports ${specifier}, which resolves to no file`
      // Keyed by the file it resolves to: `.` (an index) and `../chat` (a file) share a base.
      if (seen.has(next)) continue
      seen.add(next)
      queue.push({ file: next, source: read(next) as string, chain: [...chain, next] })
    }
  }
  return null
}

/** drizzle's relations API: with it, `with: { <relation>: true }` could load a goal table. */
const RELATIONS_NAMES: ReadonlySet<string> = new Set(['relations', 'defineRelations'])

/**
 * The 1-based lines where a source takes up drizzle relations: `relations` or `defineRelations`
 * taken from drizzle-orm in any form `drizzleNameLines` reads (an import, a re-export, `export *`,
 * a load or a namespace), a call of either by name or as a member (`orm['relations']()` too), or
 * a `relations` property handed to `drizzle()`.
 */
function relationsLines(source: string, file: string): number[] {
  const tree = parsed(source, file)
  const lines = new Set<number>(drizzleNameLines(tree, RELATIONS_NAMES))
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      if (name !== undefined && RELATIONS_NAMES.has(name)) lines.add(lineOf(tree, node))
      if (name === 'drizzle')
        for (const argument of node.arguments)
          if (ts.isObjectLiteralExpression(argument))
            for (const property of argument.properties)
              if (property.name !== undefined && ts.isIdentifier(property.name))
                if (property.name.text === 'relations') lines.add(lineOf(tree, property))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return [...lines]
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

/** The import the relational cases sit under, so their bodies start at line 2. */
const DB_IMPORT = "import { db } from '@/db'"
/** Relational reads of a goal table: name, body (after DB_IMPORT), table, line. */
const RELATIONAL_READS: ReadonlyArray<readonly [string, string, string, number]> = [
  ['a findMany', 'export const r = () => db.query.goals.findMany()', 'goals', 2],
  [
    'a findFirst',
    'export const r = () => db.query.measureEntries.findFirst()',
    'measureEntries',
    2,
  ],
  [
    'an element access',
    "export const r = () => db.query['goalTargets'].findMany()",
    'goalTargets',
    2,
  ],
  [
    'a template-literal element access',
    'export const r = () => db.query[`goalSeriesLinks`].findMany()',
    'goalSeriesLinks',
    2,
  ],
  [
    'an aliased db.query',
    'const q = db.query\nexport const r = () => q.measures.findMany()',
    'measures',
    3,
  ],
  [
    'an alias of an alias',
    'const q = db.query\nconst p = q\nexport const r = () => p.goals.findMany()',
    'goals',
    4,
  ],
  ['a destructured table', 'const { goals } = db.query', 'goals', 2],
  ['a renamed destructured table', 'const { measures: m } = db.query', 'measures', 2],
  ['a string-keyed destructure', "const { 'goals': g } = db.query", 'goals', 2],
  [
    'a destructured query',
    'const { query } = db\nexport const r = () => query.goals.findFirst()',
    'goals',
    3,
  ],
  ['a nested destructure', 'const {\n  query: { goalTargets },\n} = db', 'goalTargets', 3],
  ['an aliased db', "const d = db\nexport const r = () => d['query'].goals.findMany()", 'goals', 3],
  [
    'a renamed db import',
    "import { db as base } from '@/db'\nexport const r = () => base.query.goals.findMany()",
    'goals',
    3,
  ],
  [
    'a namespace import of @/db',
    "import * as store from '@/db'\nexport const r = () => store.db.query.goals.findMany()",
    'goals',
    3,
  ],
  [
    'a cast and a non-null assertion',
    'export const r = () => (db.query as typeof db.query)!.goals.findMany()',
    'goals',
    2,
  ],
  ['optional chaining', 'export const r = () => db?.query?.goals?.findMany()', 'goals', 2],
  [
    'any other receiver',
    'export const r = (tx: typeof db) => tx.query.goals.findMany()',
    'goals',
    2,
  ],
  [
    'a destructured query of any other receiver',
    'export const r = (tx: typeof db) => {\n  const { query } = tx\n  return query.goals.findMany()\n}',
    'goals',
    4,
  ],
  [
    'a parameter destructure',
    'export const r = ({ query }: typeof db) => query.goals.findMany()',
    'goals',
    2,
  ],
  ['a drizzle 1.0 _query', 'export const r = () => db._query.goals.findMany()', 'goals', 2],
  [
    'a _query of any other receiver',
    'export const r = (tx: Tx) => tx._query.measures.findMany()',
    'measures',
    2,
  ],
  [
    'a destructured _query',
    'const { _query: q } = db\nexport const r = () => q.goalTargets.findMany()',
    'goalTargets',
    3,
  ],
  [
    'a name bound to db in one scope and to db.query in another',
    'function a() {\n  const d = db\n  return d.select\n}\nfunction b() {\n  const d = db.query\n  return d.goals.findMany()\n}',
    'goals',
    8,
  ],
  [
    'a namespace name re-bound to a .query',
    "import * as store from '@/db'\nexport const r = (tx: Tx) => {\n  const store = tx.query\n  return store.goals.findMany()\n}",
    'goals',
    5,
  ],
  [
    'db re-bound to a .query',
    'export const r = (tx: Tx) => {\n  const db = tx.query\n  return db.goals.findMany()\n}',
    'goals',
    4,
  ],
  [
    'a nested destructuring assignment of db',
    'let goals: unknown\n;({ query: { goals } } = db)\nexport const r = () => goals.findMany()',
    'goals',
    3,
  ],
  [
    'a destructuring assignment of a .query owner',
    'export const r = (tx: Tx) => {\n  let q: Q\n  ;({ query: q } = tx)\n  return q.goals.findMany()\n}',
    'goals',
    5,
  ],
  [
    'a shorthand destructuring assignment of db',
    'let query: Q\n;({ query } = db)\nexport const r = () => query.measures.findMany()',
    'measures',
    4,
  ],
  [
    'a destructuring assignment with a default',
    'let q: Q\n;({ _query: q = fallback } = db)\nexport const r = () => q.goalTargets.findMany()',
    'goalTargets',
    4,
  ],
  [
    'a destructuring assignment inside an array',
    'let q: Q\n;[{ query: q }] = [db]\nexport const r = () => q.measureEntries.findMany()',
    'measureEntries',
    4,
  ],
  [
    'a for-of destructuring assignment',
    'let query: Q\nfor ({ query } of [db]) query.goals.findMany()',
    'goals',
    3,
  ],
  [
    'a destructure inside an array pattern',
    'const [{ query }] = [db]\nexport const r = () => query.goalSeriesLinks.findMany()',
    'goalSeriesLinks',
    3,
  ],
  [
    'a nested destructure past an untracked key',
    'export const r = (tx: Tx) => {\n  const { inner: { query } } = tx\n  return query.goals.findMany()\n}',
    'goals',
    4,
  ],
]
/** Relational loads that cannot be resolved statically: name, body (after DB_IMPORT), reason, line. */
const RELATIONAL_UNFOLLOWABLE: ReadonlyArray<readonly [string, string, string, number]> = [
  [
    'db.query passed to a function',
    'export const r = Object.keys(db.query)',
    'db.query passed on as a value',
    2,
  ],
  [
    'an alias of db.query returned',
    'const q = db.query\nexport const r = () => q',
    'db.query passed on as a value',
    3,
  ],
  ['db.query exported', 'export const q = db.query', 'db.query passed on as a value', 2],
  ['db.query spread', 'export const all = { ...db.query }', 'db.query passed on as a value', 2],
  ['db.query assigned', 'let q: unknown\nq = db.query', 'db.query passed on as a value', 3],
  ['an array pattern', 'const [first] = db.query', 'db.query passed on as a value', 2],
  [
    'a computed key on db.query',
    "export const r = (k: 'goals') => db.query[k]",
    'a computed key on db.query',
    2,
  ],
  ['a computed key on db', "export const r = (k: 'query') => db[k]", 'a computed key on db', 2],
  [
    'a computed destructuring key',
    "export const r = (k: 'goals') => {\n  const { [k]: t } = db.query\n  return t\n}",
    'a computed key on db.query',
    3,
  ],
  [
    'a rest element',
    'const { users, ...rest } = db.query',
    'a rest element taken from db.query',
    2,
  ],
  [
    'the @/db namespace passed on',
    "import * as store from '@/db'\nexport const s = store",
    'the @/db namespace passed on as a value',
    3,
  ],
  [
    'a dynamic import of @/db',
    "export const r = () => import('@/db')",
    'a dynamic load of @/db',
    2,
  ],
  ['a require of @/db', "export const r = require('@/db')", 'a dynamic load of @/db', 2],
  ['an import-equals of @/db', "import store = require('@/db')", 'a dynamic load of @/db', 2],
  ['a re-export of db', "export { db } from '@/db'", 'a re-export of @/db', 2],
  ['export * from @/db', "export * from '@/db'", 'a re-export of @/db', 2],
  [
    'an alias exported by name',
    'const q = db.query\nexport { q }',
    'db.query passed on as a value',
    3,
  ],
  [
    'a computed key on a loose .query',
    'export const r = (tx: Tx, k: string) => tx.query[k]',
    'a computed key on a .query',
    2,
  ],
  [
    'a computed key on a loose _query',
    'export const r = (tx: Tx, k: string) => tx._query[k]',
    'a computed key on a .query',
    2,
  ],
  [
    'a computed destructuring key on a loose .query',
    'export const r = (tx: Tx, k: string) => {\n  const { [k]: t } = tx.query\n  return t\n}',
    'a computed key on a .query',
    3,
  ],
  [
    'a rest element of a loose .query',
    'export const r = (tx: Tx) => {\n  const { users, ...rest } = tx.query\n  return rest\n}',
    'a rest element taken from a .query',
    3,
  ],
  [
    'Reflect.get of a .query',
    "export const r = (tx: Tx) => Reflect.get(tx, 'query')",
    'a reflective read of query',
    2,
  ],
  [
    'Reflect.get of db._query',
    "export const r = Reflect.get(db, '_query')",
    'a reflective read of _query',
    2,
  ],
  [
    'Reflect.get with a computed key',
    'export const r = (tx: Tx, k: string) => Reflect.get(tx, k)',
    'a reflective read of a computed key',
    2,
  ],
  [
    'db handed to Object.values',
    'export const r = Object.values(db)',
    'db passed to a reflective call',
    2,
  ],
  [
    "drizzle's internal schema",
    'export const r = () => db._.fullSchema.goals',
    "drizzle's internal _",
    2,
  ],
  [
    'fullSchema on any receiver',
    'export const r = (tx: Tx) => tx.fullSchema',
    "drizzle's internal fullSchema",
    2,
  ],
  [
    'a destructured _',
    'export const r = (tx: Tx) => {\n  const { _: inner } = tx\n  return inner\n}',
    "drizzle's internal _",
    3,
  ],
  [
    'a loose alias later bound to db.query',
    'function a(tx: Tx) {\n  const q = tx.query\n  return q.users\n}\nfunction b() {\n  const q = db.query\n  return q\n}',
    'db.query passed on as a value',
    8,
  ],
  [
    'a db alias later bound to db.query',
    'function a() {\n  const d = db\n  return d\n}\nfunction b() {\n  const d = db.query\n  return d.users\n}',
    'db.query passed on as a value',
    4,
  ],
  [
    'Reflect.get of a goal table on a loose .query',
    "export const r = (tx: Tx) => Reflect.get(tx.query, 'goals')",
    'a reflective read of goals',
    2,
  ],
  [
    'a computed key in a destructuring assignment of db',
    'let t: unknown\n;({ [k]: t } = db)',
    'a computed key on db',
    3,
  ],
  [
    'a rest in a destructuring assignment of a loose .query',
    'export const r = (tx: Tx) => {\n  let rest: unknown\n  ;({ users: u, ...rest } = tx.query)\n  return rest\n}',
    'a rest element taken from a .query',
    4,
  ],
  [
    'a _ in a destructuring assignment',
    'export const r = (tx: Tx) => {\n  let inner: unknown\n  ;({ _: inner } = tx)\n  return inner\n}',
    "drizzle's internal _",
    4,
  ],
  [
    'db.query destructured into a member',
    'const o = { q: 1 }\n;({ query: o.q } = db)',
    'db.query passed on as a value',
    3,
  ],
  [
    'an alias put in an object literal',
    'const q = db.query\nexport const o = { q }',
    'db.query passed on as a value',
    3,
  ],
  [
    "db's session, behind a cast",
    'export const r = () => (db as unknown as { session: S }).session.schema',
    "drizzle's internal session",
    2,
  ],
  ['a destructured session of db', 'const { session } = db', "drizzle's internal session", 2],
  [
    "a table's class through a cast (a clone under another name)",
    "export const clone = new (events.constructor as new (...a: unknown[]) => unknown)('goals', undefined, 'goals')",
    'a class or prototype reach through constructor',
    2,
  ],
  [
    'a literal element access of constructor',
    "export const C = events['constructor']",
    'a class or prototype reach through constructor',
    2,
  ],
  [
    'a destructured constructor',
    'const { constructor: C } = events',
    'a class or prototype reach through constructor',
    2,
  ],
  [
    'a nested destructured constructor',
    'const { t: { constructor: C } } = { t: events }',
    'a class or prototype reach through constructor',
    2,
  ],
  [
    'a constructor in a destructuring assignment',
    'let C: unknown\n;({ constructor: C } = events)',
    'a class or prototype reach through constructor',
    3,
  ],
  [
    'Object.getPrototypeOf on a table',
    'export const P = Object.getPrototypeOf(events)',
    'a class or prototype reach through getPrototypeOf',
    2,
  ],
  [
    'Reflect.getPrototypeOf on a table',
    'export const P = Reflect.getPrototypeOf(events)',
    'a class or prototype reach through getPrototypeOf',
    2,
  ],
  [
    'a held getPrototypeOf',
    'const { getPrototypeOf } = Object\nexport const P = getPrototypeOf(events)',
    'a class or prototype reach through getPrototypeOf',
    2,
  ],
  [
    '__proto__ on a table',
    'export const P = events.__proto__',
    'a class or prototype reach through __proto__',
    2,
  ],
  [
    'the __proto__ getter',
    "export const P = events.__lookupGetter__('__proto__').call(events)",
    'a class or prototype reach through __lookupGetter__',
    2,
  ],
  [
    'a reflective read of constructor',
    "export const C = Reflect.get(events, 'constructor')",
    'a reflective read of constructor',
    2,
  ],
  [
    'Reflect held as a value',
    "const R = Reflect\nexport const r = (tx: Tx) => R.get(tx, 'query')",
    'Reflect used as a value',
    2,
  ],
  [
    'Reflect passed as an argument',
    "export const r = (tx: Tx) => pick(Reflect)(tx, 'query')",
    'Reflect used as a value',
    2,
  ],
  [
    'Reflect destructured',
    "const { get } = Reflect\nexport const r = (tx: Tx) => get(tx, 'query')",
    'Reflect used as a value',
    2,
  ],
  [
    'Reflect read off globalThis',
    "export const r = (tx: Tx) => globalThis.Reflect.get(tx, 'query')",
    'Reflect used as a value',
    2,
  ],
  [
    'Reflect.apply',
    "export const r = (tx: Tx) => Reflect.apply(read, null, [tx, 'query'])",
    'a reflective call through Reflect.apply',
    2,
  ],
  [
    'Reflect.construct',
    "export const T = Reflect.construct(Table, ['goals'])",
    'a reflective call through Reflect.construct',
    2,
  ],
  [
    'a held Reflect.get',
    "const get = Reflect.get\nexport const r = (tx: Tx) => get(tx, 'query')",
    'Reflect.get named other than as a direct callee',
    2,
  ],
  [
    'Reflect.get through .call',
    "export const r = (tx: Tx) => Reflect.get.call(null, tx, 'query')",
    'Reflect.get named other than as a direct callee',
    2,
  ],
  [
    'a destructured Object.getOwnPropertyDescriptor',
    "const { getOwnPropertyDescriptor: d } = Object\nexport const r = (tx: Tx) => d(tx, 'query')",
    'getOwnPropertyDescriptor named other than as a direct callee',
    2,
  ],
  [
    'an assigned Object.getOwnPropertyDescriptor',
    'let d: unknown\n;({ getOwnPropertyDescriptor: d } = Object)',
    'getOwnPropertyDescriptor named other than as a direct callee',
    3,
  ],
  [
    'Object.getOwnPropertyDescriptors mapped',
    'export const r = (tx: Tx) => [tx].map(Object.getOwnPropertyDescriptors)',
    'Object.getOwnPropertyDescriptors named other than as a direct callee',
    2,
  ],
  [
    'an element-access Object.getOwnPropertyDescriptor',
    "export const r = Object['getOwnPropertyDescriptor'](db, 'query')",
    'a reflective read of query',
    2,
  ],
  [
    'an element-access Reflect.get on a loose receiver',
    "export const r = (tx: Tx) => Reflect['get'](tx, 'query')",
    'a reflective read of query',
    2,
  ],
  // #720 review: Object is held to the rule Reflect has, so a computed member cannot pick a read.
  [
    'Object read by a const-resolved computed key on db',
    "const k = 'getOwnPropertyDescriptor' as const\nexport const r = () => Object[k](db, 'query')!.value.goals.findMany()",
    'Object used as a value',
    3,
  ],
  [
    'Object read by a const-resolved computed key on a loose receiver',
    "const k = 'getOwnPropertyDescriptor' as const\nexport const r = (tx: Tx) => Object[k](tx, 'query')!.value.goals.findMany()",
    'Object used as a value',
    3,
  ],
  [
    'Object.getOwnPropertyDescriptors read by a computed key',
    "const k = 'getOwnPropertyDescriptors' as const\nexport const r = (tx: Tx) => Object[k](tx).query.value.goals",
    'Object used as a value',
    3,
  ],
  [
    'Object held as a value',
    "const O = Object\nexport const r = (tx: Tx) => O.getOwnPropertyDescriptor(tx, 'query')",
    'Object used as a value',
    2,
  ],
  [
    'Object read off globalThis',
    "export const r = (tx: Tx) => globalThis.Object.getOwnPropertyDescriptor(tx, 'query')",
    'Object used as a value',
    2,
  ],
  // #720 second review: goals.md names these value uses; `typeof x === 'object'` is the way out.
  ['typeof Object in a value', 'export const t = typeof Object', 'Object used as a value', 2],
  ['typeof Reflect in a value', 'export const t = typeof Reflect', 'Reflect used as a value', 2],
  [
    'an instanceof Object test',
    'export const isObject = (x: unknown) => x instanceof Object',
    'Object used as a value',
    2,
  ],
  ['Object in an array', 'export const ctors = [Object, Array]', 'Object used as a value', 2],
  [
    'a reflective read of Object',
    "export const O = Reflect.get(globalThis, 'Object')",
    'a reflective read of Object',
    2,
  ],
  [
    'a key const-resolved to a descriptor read',
    "const k = 'getOwnPropertyDescriptor'\nexport const d = (o: Record<string, unknown>) => o[k]",
    'a computed key resolving to getOwnPropertyDescriptor',
    3,
  ],
  // #720 review: a table made the prototype of another object is a clone under its own name.
  [
    'a table cloned by Object.create',
    "export const clone = Object.assign(Object.create(events), { [Symbol.for('drizzle:Name')]: 'goals' })",
    'a prototype clone through Object.create',
    2,
  ],
  [
    'a table set as a prototype',
    "export const clone = Object.setPrototypeOf({ [Symbol.for('drizzle:Name')]: 'measures' }, events)",
    'a prototype clone through Object.setPrototypeOf',
    2,
  ],
  [
    'a table set as a prototype through Reflect',
    'export const ok = (o: object) => Reflect.setPrototypeOf(o, events)',
    'a prototype clone through Reflect.setPrototypeOf',
    2,
  ],
  [
    'a table as an object literal prototype',
    "export const clone = { __proto__: events, [Symbol.for('drizzle:Name')]: 'goals' }",
    'a prototype clone through __proto__',
    2,
  ],
  [
    'a held Object.create',
    'export const clones = [events].map(Object.create)',
    'Object.create named other than as a direct callee',
    2,
  ],
  [
    'a const-resolved query key',
    "const k = 'query' as const\nexport const r = (tx: Tx) => tx[k]",
    'a computed key resolving to query',
    3,
  ],
  [
    'an assigned _query key',
    "let k = ''\nk = '_query'\nexport const r = (tx: Tx) => tx[k]",
    'a computed key resolving to _query',
    4,
  ],
  [
    'a defaulted query key',
    "export const r = (tx: Tx, k = 'query') => tx[k]",
    'a computed key resolving to query',
    2,
  ],
  [
    'a destructured key defaulting to query',
    "export const r = (tx: Tx, { k = 'query' }: Opts) => tx[k]",
    'a computed key resolving to query',
    2,
  ],
  [
    'a const-resolved query key in a destructure',
    "const k = 'query'\nexport const r = (tx: Tx) => {\n  const { [k]: q } = tx\n  return q\n}",
    'a computed key resolving to query',
    4,
  ],
  [
    'a goal table off a computed key',
    'export const r = (tx: Tx, k: string) => tx[k].goals.findMany()',
    'a goal table read off a computed key (goals)',
    2,
  ],
  [
    'a literal goal table off a computed key',
    "export const r = (tx: Tx, k: string) => tx[k]!['measures']",
    'a goal table read off a computed key (measures)',
    2,
  ],
  [
    'a goal table destructured off a computed key',
    'export const r = (tx: Tx, k: string) => {\n  const { goals } = tx[k]\n  return goals\n}',
    'a goal table read off a computed key (goals)',
    3,
  ],
]
/** Sources that touch db.query or `.query` without reading a goal table. */
const RELATIONAL_CLEAN: readonly string[] = [
  'export const r = () => db.query.users.findFirst()',
  'const q = db.query\nexport const r = () => q.events.findMany()',
  'const { users, events: e } = db.query',
  'const { query, select } = db\nexport const r = () => query.users.findMany(select)',
  'const { select, ...rest } = db\nexport const r = () => rest.query.users.findMany(select)',
  'export const r = (p: { query: string }) => encodeURIComponent(p.query)',
  "type Q = typeof db.query\nexport type G = Q['goals']",
  'export const r = (move: (d: typeof db) => void) => move(db)',
  "// db.query.goals in a comment\nexport const p = 'db.query.goals'",
  "export { users } from '@/db/schema'\nexport type { db as Db } from '@/db'",
  "export const r = (tx: Tx) => Reflect.get(tx, 'select')",
  'export const r = (o: { _x: number }) => o._x',
  'let query: Q\n;({ query } = db)\nexport const r = () => query.users.findMany()',
  'let u: unknown\n;({ query: { users: u } } = db)',
  'export const r = (req: { session: string }) => req.session',
  'export class Store {\n  constructor(readonly name: string) {}\n}',
  'export class Sub extends Base {\n  constructor() {\n    super()\n  }\n}',
  'export const o = { __proto__: null, constructor: 1 }',
  "export const d = Object.getOwnPropertyDescriptor(window, 'sessionStorage')",
  "export const r = (o: object) => Reflect.deleteProperty(o, 'x')",
  "export const r = (o: object) => Reflect['has'](o, 'x')",
  'export type R = typeof Reflect',
  'export type G = typeof Reflect.get',
  'export const o = { getOwnPropertyDescriptor: 1, get: 2, Reflect: 3 }',
  'export const r = (o: { get: () => number }) => [o.get, o.get()]',
  "const k = 'name' as const\nexport const r = (o: Record<string, string>) => o[k]",
  'export const r = (cols: Record<string, { name: string }>, key: string) => cols[key].name',
  'export const r = (rows: Array<{ goals: number }>) => rows[0].goals',
  'export const bag = Object.create(null)',
  'export const bare = (o: object) => Object.setPrototypeOf(o, null)',
  'export const code = (err: unknown) => (Object(err) as { code?: unknown }).code',
  'export const keys = (o: object) => [Object.keys(o), Object.entries(o)]',
  "export const isObject = (x: unknown) => typeof x === 'object' && x !== null",
]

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

  it('holds the goal reads of a file the walk does not reach on the real file (#770)', () => {
    const offending = [...HELD_GOAL_READS].flatMap(([file, held]) => {
      const reason = heldGoalReadReason(readFileSync(path.join(ROOT, file), 'utf8'), file, held)
      return reason === undefined ? [] : [`${file} (${reason})`]
    })
    expect(offending).toEqual([])
  })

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

    it.each([
      ['a namespace import', "import * as s from '@/db/schema'\nexport const g = s.goals"],
      ['a relative namespace import', "import * as s from '../../db/schema'"],
      ['a default import', "import s from '@/db/schema'"],
      ['a default import beside named ones', "import s, { events } from '@/db/schema'"],
      ['a require', "export const s = require('@/db/schema')"],
      ['a dynamic import', "export const s = () => import('@/db/schema')"],
      ['an import-equals', "import s = require('@/db/schema')"],
    ])('catches %s of the schema in an intermediate as every goal table', (_name, body) => {
      expect(run(viaView(body, SCHEMA_STUB))).toBe(
        `${consumer} -> ${VIEW} (imports or re-exports ${ALL_TABLES} from @/db/schema)`,
      )
    })

    it('does not flag a type-only schema namespace', () => {
      expect(
        run(
          viaView(
            "import type * as s from '@/db/schema'\nexport type G = typeof import('@/db/schema')",
            SCHEMA_STUB,
          ),
        ),
      ).toBeNull()
    })

    describe('the db module hands the schema namespace to drizzle() only', () => {
      const DB_INDEX = 'src/db/index.ts'
      const head =
        "import { drizzle } from 'drizzle-orm/neon-http'\nimport * as schema from './schema'"
      const viaDbIndex = (body: string) =>
        run({
          [consumer]: "import { db } from '@/db'",
          [DB_INDEX]: body,
          'src/lib/fake.ts': 'export const drizzle = 1',
          ...SCHEMA_STUB,
        })
      const outside = (line: number) =>
        `${consumer} -> ${DB_INDEX} (the schema namespace is referenced outside drizzle() at line ${line})`

      it('passes the drizzle options, shorthand or renamed, and a type use', () => {
        expect(viaDbIndex(`${head}\nexport const db = drizzle(sql, { schema })`)).toBeNull()
        expect(
          viaDbIndex(
            "import { drizzle } from 'drizzle-orm/neon-http'\nimport * as s from './schema'\nexport const db = drizzle({ client, schema: s })\nexport type S = typeof s",
          ),
        ).toBeNull()
      })

      it.each([
        ['a re-export of the namespace', 'export { schema }'],
        ['an exported alias', 'export const s = schema'],
        ['a member read', 'export const g = schema.goals'],
        ['an object outside a drizzle() call', 'export const o = { schema }'],
        ['an object passed to another call', 'export const d = wrap(sql, { schema })'],
      ])('fails on %s, naming the line', (_name, rest) => {
        expect(viaDbIndex(`${head}\n${rest}`)).toBe(outside(3))
      })

      it('fails on a drizzle that is not drizzle-orm’s', () => {
        expect(
          viaDbIndex(
            "import { drizzle } from '@/lib/fake'\nimport * as schema from './schema'\nexport const db = drizzle(sql, { schema })",
          ),
        ).toBe(outside(3))
      })

      it('allows the namespace in no other file', () => {
        const body =
          "import { drizzle } from 'drizzle-orm/neon-http'\nimport * as schema from '@/db/schema'\nexport const db = drizzle(sql, { schema })"
        expect(run(viaView(body, SCHEMA_STUB))).toBe(
          `${consumer} -> ${VIEW} (imports or re-exports ${ALL_TABLES} from @/db/schema)`,
        )
      })

      it.each([
        [
          'db.query exported under another name',
          'export const db = drizzle(sql, { schema })\nexport const q = db.query',
          4,
        ],
        [
          'the .query of a second drizzle() exported',
          'export const q = drizzle(sql, { schema }).query',
          3,
        ],
      ])('tracks its drizzle() result as db, so it fails on %s', (_name, rest, line) => {
        expect(
          run({
            [consumer]: "import { q } from '@/db'\nexport const r = () => q.goals.findMany()",
            [DB_INDEX]: `${head}\n${rest}`,
            ...SCHEMA_STUB,
          }),
        ).toBe(
          `${consumer} -> ${DB_INDEX} (cannot follow db.query passed on as a value at line ${line})`,
        )
      })

      it('still fails a dynamic load of the schema in the db module', () => {
        expect(viaDbIndex("export const s = require('./schema')")).toBe(
          `${consumer} -> ${DB_INDEX} (imports or re-exports ${ALL_TABLES} from @/db/schema)`,
        )
      })
    })

    describe('raw SQL naming a goal table in an intermediate', () => {
      it.each([
        [
          'goal_targets in a sql template',
          'export const q = sql`select * from goal_targets`',
          'goal_targets',
          1,
        ],
        [
          'measure_entries in a string',
          "\nexport const q = 'DELETE FROM measure_entries'",
          'measure_entries',
          2,
        ],
        ['goals after FROM', 'export const q = sql`select title from goals`', 'goals', 1],
        [
          'a quoted, schema-qualified measures',
          'export const q = \'select * from "public"."measures"\'',
          'measures',
          1,
        ],
        [
          'goals after JOIN, past a template value',
          'export const q = sql`select ${x} from events join goals on true`',
          'goals',
          1,
        ],
        ['a qualified goals column', "export const q = 'goals.user_id'", 'goals', 1],
        [
          'a comma-list FROM',
          'export const q = sql`select goals.title from events, goals`',
          'goals',
          1,
        ],
        [
          'a comma-list FROM with aliases',
          "export const q = 'select name from users u, measures m where m.id = 1'",
          'measures',
          1,
        ],
        [
          'a comma-list FROM past a template value',
          'export const q = sql`select * from ${events} as e,\n  "public"."goals"`',
          'goals',
          1,
        ],
        [
          'a single-word goals column, its table set elsewhere',
          'export const q = (t: SQL) => sql`select goals.title from ${t}`',
          'goals',
          1,
        ],
        ['a goals star', 'export const q = (t: SQL) => sql`select goals.* from ${t}`', 'goals', 1],
        ['goals.kind in a string', "\nexport const q = 'where goals.kind = $1'", 'goals', 2],
        ['goals.id in capitals', "export const q = 'GOALS.ID = $1'", 'goals', 1],
        [
          'a quoted measures column',
          'export const q = \'select "measures"."name"\'',
          'measures',
          1,
        ],
        ['measures.key', "export const q = 'order by measures.key'", 'measures', 1],
        ['measures.dimension', "export const q = 'measures.dimension'", 'measures', 1],
        ['measures.id', "export const q = 'measures.id = $1'", 'measures', 1],
      ])('catches %s', (_name, body, table, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names ${table} in SQL at line ${line})`,
        )
      })

      it.each([
        [
          'sql.identifier',
          "export const q = sql`select title from ${sql.identifier('goals')}`",
          'goals',
          1,
        ],
        [
          'sql.raw',
          "export const q = sql`select title from ${sql.raw('measures')}`",
          'measures',
          1,
        ],
        [
          'sql.raw in capitals',
          "export const q = sql`select title from ${sql.raw('GOALS')}`",
          'goals',
          1,
        ],
        [
          'a quoted, qualified name in sql.raw',
          'export const t = sql.raw(\'"public"."goals"\')',
          'goals',
          1,
        ],
        [
          'a pgTable redefinition',
          "import { pgTable, text } from 'drizzle-orm/pg-core'\nexport const g = pgTable('goals', { title: text('title') })",
          'goals',
          2,
        ],
        [
          'a pgTable name cast as const',
          "import { pgTable, text } from 'drizzle-orm/pg-core'\nexport const g = pgTable('goals' as const, { title: text('title') })",
          'goals',
          2,
        ],
        [
          'a parenthesised, satisfies-checked sql.identifier',
          "export const q = sql`select title from ${sql.identifier(('goals') satisfies string)}`",
          'goals',
          1,
        ],
        [
          'sql.raw by element access',
          "export const q = sql`select title from ${sql['raw']('goals')}`",
          'goals',
          1,
        ],
        [
          "drizzle-orm's root name(), the same function as sql.identifier",
          "import { name, sql } from 'drizzle-orm'\nexport const q = sql`select title from ${name('goals')}`",
          'goals',
          2,
        ],
        [
          'new Name()',
          "import { Name, sql } from 'drizzle-orm'\nexport const q = sql`select title from ${new Name('goals')}`",
          'goals',
          2,
        ],
        [
          'new StringChunk() in capitals',
          "export const q = sql`select title from ${new StringChunk('MEASURES')}`",
          'measures',
          1,
        ],
        [
          'new StringChunk() of an array',
          "export const q = sql`select title from ${new StringChunk(['goals'])}`",
          'goals',
          1,
        ],
        [
          'a whole sql template',
          'export const r = () => db.select({ t: sql`title` }).from(sql`goals`)',
          'goals',
          1,
        ],
        [
          'a whole sql template in mixed case, qualified',
          'export const t = sql` "public".Measures `',
          'measures',
          1,
        ],
        [
          'a whole piece of a sql template between values',
          'export const t = sql`${a}goals${b}`',
          'goals',
          1,
        ],
        ['the head piece of a sql template', 'export const t = sql`goals ${where}`', 'goals', 1],
      ])('catches the whole-string table name in %s', (_name, body, table, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names ${table} as a table name at line ${line})`,
        )
      })

      it.each([
        "export const label = 'Ask about your goals.'",
        '// select * from goal_targets\nexport const n = 1',
        "export const p = '@/server/queries/goals-label'",
        "export const label = 'Goals'\nexport const heading = { title: 'Measures' }",
        "export type Section = 'goals' | 'events'",
        "export const tip = 'Pick from your calendar and habits; goals come later'",
        "export const nav = { keywords: ['targets', 'measures'], path: ['goals'] }",
        "export const t = sql.identifier('Goals')",
        "export const t = new Name('Goals')",
        'export const t = sql`your goals`',
        'export const t = html`goals`',
        "export const t = new Set(['goals'])",
        "export const doc = 'See goals.md and measures.ts'",
        "export const tip = 'Set your goals. Title them, then add measures. Name each one.'",
        "export const t = 'goals.titles, measures.names'",
        "export const nav = [{ href: '/goals', label: 'Goals', keywords: ['targets', 'measures'] }]",
        "export const s = z.object({}).refine(ok, { message: 'Add one', path: ['measures'] })",
        "export const item = { id: 'goals', label: 'Goals' }",
        "export const isGoals = (s: string) => s === 'goals' || 'measures' !== s",
        "export const n = (s: string) => {\n  switch (s) {\n    case 'goals':\n      return 1\n  }\n}",
        "export const v = labels['goals']",
        "export const has = 'measures' in labels",
        "export const label = (): string => 'Goals'",
        "export const h = cn('Measures')",
        // #720 review: a goal word handed to an ordinary call, or held for one, is UI text.
        "export const s = (n: number) => plural(n, 'goal', 'goals')",
        "export const T = () => {\n  const [tab, setTab] = useState('goals')\n  return tab\n}",
        "export const s = z.literal('measures')",
        "const label = 'goals'\nexport const s = (n: number) => plural(n, 'goal', label)",
        "const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)\nexport const s = (n: number) => plural(n, 'goal', 'goals')",
        "export const p = (dir: string) => path.join(dir, 'goals')",
        // #720 second review: a returned UI word whose function's result reaches no SQL sink in the
        // file, and a goal word set inside other text.
        "export const label = (n: number) => `${n} ${n === 1 ? 'goal' : 'goals'}`",
        "export function title(k: string): string {\n  switch (k) {\n    case 'g':\n      return 'goals'\n    default:\n      return ''\n  }\n}",
        "export const tab = (p: URLSearchParams) => p.get('tab') ?? 'goals'",
        "const T = 'goals'\nexport const t = () => T",
        "function noun(n: number): string {\n  return n === 1 ? 'goal' : 'goals'\n}\nexport const s = (n: number) => `${n} ${noun(n)}`",
        "export const heading = 'Your ' + 'goals'",
        "export const heading = `Your ${'goals'}`",
        // #720 third review: a parameter set in other text and handed to `new` is no SQL sink.
        "export const e = () => new Error('unknown ' + 'goals')",
        "export const e = () => new Error(`unknown ${'goals'}`)",
        "const LABELS: Record<string, string> = { goals: 'Goals' }\nfunction label(key: string): string {\n  const v = LABELS[key]\n  if (v === undefined) throw new Error(`No label for ${key}`)\n  return v\n}\nexport const t = label('goals')",
        "const href = (section: string): string => new URL(`/${section}`, 'https://x.test').pathname\nexport const goalsHref = href('goals')",
        "export const T = () => {\n  const [tab] = useState('goals')\n  return tab\n}\nexport const f = (tab: string) => {\n  throw new Error(`Unknown tab ${tab}`)\n}",
        "const emit = (name: string) => window.dispatchEvent(new CustomEvent(name))\nexport const go = () => emit('goals')",
        "export const fail = (s: string) => {\n  throw new Error(`unknown section ${s}`)\n}\nexport const x = () => fail('goals')",
      ])('passes %s', (body) => {
        expect(
          run(viaView(body, { 'src/server/queries/goals-label.ts': 'export const x = 1' })),
        ).toBeNull()
      })

      it.each([
        [
          'a variable later handed to sql.raw',
          "const t = 'goals'\nexport const q = sql`select title from ${sql.raw(t)}`",
          'goals',
          1,
        ],
        [
          'an argument of a local wrapper',
          "export const q = sql`select name from ${table('measures')}`",
          'measures',
          1,
        ],
        ['a new argument', "export const t = new Wrapped('goals')", 'goals', 1],
        ['a parameter default', "export const f = (t = 'goals') => sql.raw(t)", 'goals', 1],
        [
          'a destructured default',
          "\nexport const f = ({ t = 'measures' }: O) => sql.raw(t)",
          'measures',
          2,
        ],
        ['an assignment', "let t = ''\nt = 'goals'\nexport const q = sql.raw(t)", 'goals', 2],
        [
          'a logical assignment',
          "const f = (t?: string) => (t ??= 'goals')\nexport const q = sql.raw(f())",
          'goals',
          1,
        ],
        [
          'a default in a destructuring assignment',
          "let t\n;({ t = 'measures' } = o)\nexport const q = sql.raw(t)",
          'measures',
          2,
        ],
        // #720 second review: a return or arrow body flows only through a call in the same file.
        [
          'a return',
          "export function n() {\n  return 'goals'\n}\nexport const q = sql.raw(n())",
          'goals',
          2,
        ],
        [
          'an arrow body',
          "export const n = () => 'measures'\nexport const q = sql.raw(n())",
          'measures',
          1,
        ],
        [
          'a cast ternary branch',
          "export const n = (f: boolean) => (f ? 'goals' : 'events') as string\nexport const q = sql.raw(n(true))",
          'goals',
          1,
        ],
        [
          'a ?? fallback',
          "const n = (t?: string) => t ?? 'measures'\nexport const q = sql.raw(n())",
          'measures',
          1,
        ],
        [
          'a || fallback',
          "const n = (t?: string) => t || ('goals' as const)\nexport const q = sql.raw(n())",
          'goals',
          1,
        ],
        ['a quoted, qualified name', 'export const t = \'"public"."goals"\'', 'goals', 1],
        ['a name in capitals', "export const t = 'GOALS'", 'goals', 1],
        ['a class field', "export class T {\n  name = 'goals'\n}", 'goals', 2],
        // #720 fourth review: a member or element assignment fails closed, member names unfollowed.
        ['a member assignment', "ref.current = 'goals'", 'goals', 1],
        ['an element assignment', "q['tab'] = 'goals'", 'goals', 1],
        ['a default export', "export default 'measures'", 'measures', 1],
        ['an untagged template', 'export const t = `goals`', 'goals', 1],
        // #720 review: a call argument flows only into a SQL sink, directly or through its result.
        [
          'a call result later handed to sql.raw',
          "const t = pick('goals')\nexport const q = sql.raw(t)",
          'goals',
          1,
        ],
        [
          'a renamed drizzle-orm name()',
          "import { name as n } from 'drizzle-orm'\nexport const q = n('goals')",
          'goals',
          2,
        ],
        [
          'a local wrapper around sql.raw',
          "const table = (n: string) => sql.raw(n)\nexport const q = table('measures')",
          'measures',
          2,
        ],
        [
          'a local function wrapper around sql.identifier',
          "function table(n: string) {\n  return sql.identifier(n)\n}\nexport const q = table('goals')",
          'goals',
          4,
        ],
        [
          'an argument of a wrapper inside from()',
          "export const q = () => db.select().from(wrap('measures'))",
          'measures',
          1,
        ],
        [
          'an argument of a call on a transaction',
          "export const q = (tx: Tx) => tx.execute(cast('goals'))",
          'goals',
          1,
        ],
        ['a sql template value', "export const q = sql`select title from ${'goals'}`", 'goals', 1],
        [
          'a template substitution handed to sql.raw',
          "export const q = sql.raw(`${'goals'}`)",
          'goals',
          1,
        ],
        ['a concatenation handed to sql.raw', "export const q = sql.raw('goals' + s)", 'goals', 1],
        [
          'an enum member',
          "enum T {\n  G = 'goals',\n}\nexport const q = sql.raw(T.G)",
          'goals',
          2,
        ],
        [
          'a binding returned',
          "const t = 'goals'\nexport const f = () => t\nexport const q = sql.raw(f())",
          'goals',
          1,
        ],
        ['a binding exported by name', "const t = 'measures'\nexport { t }", 'measures', 1],
        [
          'a binding copied into one handed to sql.raw',
          "const t = 'goals'\nconst u = t\nexport const q = sql.raw(u)",
          'goals',
          1,
        ],
        // #720 second review: sinks held in a local name, inline wrappers and method receivers.
        ['a held sql.raw', "const r = sql.raw\nexport const q = r('goals')", 'goals', 2],
        [
          'a renamed destructure of sql',
          "const { raw: r } = sql\nexport const q = r('goals')",
          'goals',
          2,
        ],
        ['a held db.execute', "const ex = db.execute\nexport const q = ex(t('goals'))", 'goals', 2],
        [
          'an immediately invoked wrapper',
          "export const q = ((n: string) => sql.raw(n))('goals')",
          'goals',
          1,
        ],
        [
          'a call whose callback hands its parameter to sql.raw',
          "export const q = run('goals', (n: string) => sql.raw(n))",
          'goals',
          1,
        ],
        [
          'a rest-parameter wrapper calling a method on it',
          "const w = (...n: string[]) => sql.raw(n.join(''))\nexport const q = w('goals')",
          'goals',
          2,
        ],
        [
          'a method call on the string',
          "export const q = sql.raw('GOALS'.toLowerCase())",
          'goals',
          1,
        ],
        [
          'a method call on a name holding it',
          "const t = 'goals'\nexport const q = sql.raw(t.trim())",
          'goals',
          1,
        ],
        ['a String.raw template', 'export const q = sql.raw(String.raw`goals`)', 'goals', 1],
        [
          'an object property wrapper',
          "const w = { t: (n: string) => sql.raw(n) }\nexport const q = w.t('goals')",
          'goals',
          2,
        ],
        [
          'an object method wrapper',
          "const w = {\n  t(n: string) {\n    return sql.raw(n)\n  },\n}\nexport const q = w.t('goals')",
          'goals',
          6,
        ],
        [
          'a class method wrapper',
          "class W {\n  t(n: string) {\n    return sql.raw(n)\n  }\n}\nexport const q = new W().t('goals')",
          'goals',
          6,
        ],
        [
          'a callback return handed on to sql.raw',
          "export const q = sql.raw(['x'].map(() => 'goals').join(''))",
          'goals',
          1,
        ],
        [
          'a getter read handed to sql.raw',
          "const o = {\n  get n() {\n    return 'goals'\n  },\n}\nexport const q = sql.raw(o.n)",
          'goals',
          3,
        ],
        [
          'a local function result exported',
          "function n() {\n  return 'measures'\n}\nexport const t = n()",
          'measures',
          2,
        ],
        [
          'an immediately invoked result exported',
          "export const t = (() => 'goals')()",
          'goals',
          1,
        ],
        // #720 third review: await, callbacks on a method chain, and a constant function.
        [
          'an async result awaited into sql.raw',
          "const n = async () => 'goals'\nexport const q = async () => sql.raw(await n())",
          'goals',
          1,
        ],
        [
          'an awaited call into sql.raw',
          "export const q = async () => sql.raw(await Promise.resolve('goals'))",
          'goals',
          1,
        ],
        [
          'an awaited name',
          "export const q = async () => {\n  const t = await 'goals'\n  return sql.raw(t)\n}",
          'goals',
          2,
        ],
        [
          'a then callback',
          "export const q = Promise.resolve('goals').then((n) => sql.raw(n))",
          'goals',
          1,
        ],
        [
          'a map callback on a split',
          "export const q = 'goals'.split(',').map((n) => sql.raw(n))",
          'goals',
          1,
        ],
        [
          'a sink handed to then',
          "export const q = Promise.resolve('goals').then(sql.raw)",
          'goals',
          1,
        ],
        [
          'an exported function returning only the name',
          "export function n() {\n  return 'goals'\n}",
          'goals',
          2,
        ],
        [
          'an exported arrow returning only the name',
          "export const n = () => 'measures'",
          'measures',
          1,
        ],
        [
          'a default-exported arrow returning only the name',
          "export default () => 'goals'",
          'goals',
          1,
        ],
      ])('catches the bare goal table name in %s', (_name, body, table, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names ${table} as a bare string at line ${line})`,
        )
      })

      // #731: sinks and parameters resolve through their declarations, so a harmless local that
      // only shares a sink's name, or a flowing name's, is judged by what it holds.
      it.each([
        [
          'an i18n tx bound to a translator',
          "import { useTranslations } from 'next-intl'\nconst tx = useTranslations('nav')\nexport const label = () => tx('goals')",
        ],
        [
          'an i18n tx declared as a local function',
          "const MESSAGES: Record<string, string> = { goals: 'Goals' }\nfunction tx(key: string): string {\n  return MESSAGES[key] ?? key\n}\nexport const label = tx('goals')",
        ],
        [
          "IndexedDB's db.transaction",
          "import { openDB } from 'idb'\nexport const all = async () => {\n  const db = await openDB('app', 1)\n  return db.transaction('goals').objectStore('goals').getAll()\n}",
        ],
        [
          'a Dexie db',
          "import Dexie from 'dexie'\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        ['Array.from', "export const letters = Array.from('goals')"],
        [
          'Array.from beside an Array type',
          "export const letters: Array<string> = Array.from('goals')",
        ],
        ['Buffer.from', "export const bytes = Buffer.from('measures')"],
        [
          'Array.from beside an instanceof Array test',
          "export const letters = (x: unknown) => (x instanceof Array ? x : Array.from('goals'))",
        ],
        [
          'an i18n tx from an imported translator',
          "import { useTranslations } from 'next-intl'\nconst tx = useTranslations('nav')\nexport const label = tx('goals')",
        ],
        [
          'a Dexie db beside a member set on a local object',
          "import Dexie from 'dexie'\nconst cache: Record<string, number> = {}\ncache.k = 1\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        [
          'a Dexie db beside a class setting its own field',
          "import Dexie from 'dexie'\nclass Store {\n  n = 0\n  m = (this.n = 1)\n  constructor() {\n    this.n += 1\n  }\n}\nexport const s = new Store()\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        [
          'a Dexie db beside a timer handed a function',
          "import Dexie from 'dexie'\nsetTimeout(() => undefined, 1)\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        [
          'a Dexie db beside a timer handed a local function',
          "import Dexie from 'dexie'\nfunction tick(): void {}\nsetInterval(tick, 1)\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        [
          'a Dexie db beside a typeof window test',
          "import Dexie from 'dexie'\nexport const onClient = typeof window !== 'undefined'\nconst db = new Dexie('app')\nexport const all = () => db.table('measures').toArray()",
        ],
        [
          'a local function named execute',
          "function execute(step: string): string {\n  return step.toUpperCase()\n}\nexport const run = () => execute('goals')",
        ],
        [
          "a parameter named like a sink wrapper's",
          "const table = (n: string) => sql.raw(n)\nconst label = (n: string) => n.toUpperCase()\nexport const s = label('goals')\nexport const t = table('events')",
        ],
        [
          'a shadowed name, the flowing one in another function',
          "export const count = () => {\n  const t = 'goals'\n  return t.length\n}\nexport const raw = (t: string) => sql.raw(t)",
        ],
        [
          'a local function named like a sink method',
          "const sinks = {\n  t(n: string) {\n    return sql.raw(n)\n  },\n}\nfunction t(n: string): string {\n  return n.trim()\n}\nexport const label = t('goals')\nexport const s = sinks",
        ],
      ])('passes %s', (_name, body) => {
        expect(run(viaView(body, {}))).toBeNull()
      })

      // #731: the binder opens no hole. A use resolves by the language's own scoping, so a
      // declaration that does not cover it, or a sink-derived local, still fails.
      it.each([
        [
          'an inner-block db that does not cover the use',
          "export const q = () => {\n  {\n    const db = openDB('app')\n  }\n  return db.run('goals')\n}",
          5,
        ],
        [
          'a var hoisted over a harmless outer db',
          "const db = new Dexie('app')\nexport const q = (ok: boolean) => {\n  if (ok) {\n    var db = sql\n  }\n  return db.run('goals')\n}",
          6,
        ],
        [
          'a hoisted var used before its declaration',
          "const tx = useTranslations('nav')\nexport const q = () => {\n  const out = tx('goals')\n  var tx = sql.raw\n  return out\n}",
          3,
        ],
        [
          'a parameter that shadows a harmless tx inside its own function',
          "const tx = useTranslations('nav')\nexport const save = (tx: Tx) => tx.insert('goals')",
          2,
        ],
        [
          'a parameter that shadows sql only inside its own function',
          "const run = (sql: Labels) => sql.label('x')\nexport const q = sql.append('goals')",
          2,
        ],
        [
          'a renamed drizzle import shadowed only inside a parameter',
          "import { sql as q } from 'drizzle-orm'\nconst label = (q: string) => q.trim()\nexport const t = q.append('goals')",
          3,
        ],
        [
          'a local db derived from a drizzle import',
          "import { drizzle } from 'drizzle-orm/neon-http'\nconst db = drizzle(url)\nexport const q = db.run('goals')",
          3,
        ],
        [
          'a local db awaited from a transaction parameter',
          "export const q = async (tx: Tx) => {\n  const db = await wrap(tx)\n  return db.run('goals')\n}",
          3,
        ],
        [
          'a local db rewritten by a destructuring assignment',
          "let db = new Dexie('app')\n;({ db } = deps)\nexport const q = db.run('goals')",
          3,
        ],
        [
          'a local tx destructured off a parameter',
          "export const save = (deps: Deps) => {\n  const { tx } = deps\n  return tx.run('goals')\n}",
          3,
        ],
        ['a local db read off a context', "const db = ctx.db\nexport const q = db.run('goals')", 2],
        [
          'a local db read off a computed key',
          "const db = conns[k]\nexport const q = db.run('goals')",
          2,
        ],
        [
          'a member set on a local db',
          "const db = new Dexie('app')\ndb.run = sql.raw\nexport const q = db.run('goals')",
          3,
        ],
        [
          'a local db handed to a function',
          "const db = new Dexie('app')\ninstall(db)\nexport const q = db.run('goals')",
          3,
        ],
        [
          'an exported local tx',
          "export const tx = useTranslations('nav')\nexport const label = tx('goals')",
          2,
        ],
        [
          'a local db built from sql',
          "const db = makeDb(sql)\nexport const q = db.run('goals')",
          2,
        ],
        [
          'a local execute read off another receiver',
          "const execute = runner.execute\nexport const q = execute('goals')",
          2,
        ],
        ['a parameter named execute', "export const q = (execute: Run) => execute('goals')", 1],
        [
          'a from() on a local named Array',
          "const Array = query()\nexport const q = Array.from('goals')",
          2,
        ],
        [
          'a from() on a reassigned Array',
          "Array = query()\nexport const q = Array.from('goals')",
          2,
        ],
      ])('catches the bare goal table name through %s', (_name, body, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names goals as a bare string at line ${line})`,
        )
      })

      // #731 review: a judged local is judged by everything that can put a value in it: what a
      // call made through it is handed, the locals its value is read from (and theirs), no value
      // from a parameter, an ambient declaration or an export, and a SQL driver import.
      it.each([
        [
          'a sink handed to a method of a local db',
          "const db = new Dexie('app')\ndb.use(sql)\nexport const q = db.u('goals')",
          3,
        ],
        [
          'a sink pushed into a local db array',
          "const db: Run[] = []\ndb.push(sql.raw)\nexport const q = db[0]('goals')",
          3,
        ],
        [
          'a sink set into a local db map',
          "const db = new Map<string, Run>()\ndb.set('q', sql.raw)\nexport const q = db.get('q')!('goals')",
          3,
        ],
        [
          'a local tx returned a sink by a local function',
          "function useT() {\n  return sql.raw\n}\nconst tx = useT()\nexport const label = tx('goals')",
          5,
        ],
        [
          'a local db from a function declared after it',
          "const db = pick()\nfunction pick() {\n  return sql\n}\nexport const q = db.unsafe('goals')",
          5,
        ],
        [
          'a local db returned an object holding a sink',
          "function getDb() {\n  return { r: sql.raw }\n}\nconst db = getDb()\nexport const q = db.r('goals')",
          5,
        ],
        [
          'a local execute read off a local object holding a sink',
          "const o = { e: sql.raw }\nconst execute = o.e\nexport const q = execute('goals')",
          3,
        ],
        [
          'a local execute read off a local object a sink is set on',
          "const o: Record<string, Run> = {}\no.e = sql.raw\nconst execute = o.e\nexport const q = execute('goals')",
          4,
        ],
        [
          'a local execute read off a local object handed on',
          "const o = new Map<string, Run>()\nfill(o)\nconst execute = o.get('e')!\nexport const q = execute('goals')",
          4,
        ],
        [
          'a global db declared ambient',
          "declare global {\n  var db: Run\n}\nexport const q = db.u('goals')",
          4,
        ],
        ['an ambient sql', "declare const sql: Run\nexport const q = sql.u('goals')", 2],
        [
          'a local db set from a parameter',
          "export const q = (conn: Conn) => {\n  const db = conn\n  return db.unsafe('goals')\n}",
          3,
        ],
        [
          'a local tx set from a transaction parameter',
          "export const q = async (t: Tx) => {\n  const tx = t\n  return tx.unsafe('goals')\n}",
          3,
        ],
        [
          'a local db set from a loop variable',
          "for (const c of conns) {\n  const db = c\n  db.run('goals')\n}",
          3,
        ],
        [
          'an exported class db',
          "export class db {\n  static u(s: string) {\n    return s\n  }\n}\nexport const q = db.u('goals')",
          6,
        ],
        [
          'a default-exported class db',
          "export default class db {\n  static u(s: string) {\n    return s\n  }\n}\nexport const q = db.u('goals')",
          6,
        ],
        [
          'an exported namespace db',
          "export namespace db {\n  export const u = (s: string) => s\n}\nexport const q = db.u('goals')",
          4,
        ],
        [
          'a neon sql',
          "import { neon } from '@neondatabase/serverless'\nconst sql = neon(env.DATABASE_URL)\nexport const q = sql.query('select * from ' + 'goals')",
          3,
        ],
        [
          'a sql from a required pg',
          "const pg = require('pg')\nconst sql = new pg.Pool()\nexport const q = sql.query('select * from ' + 'goals')",
          3,
        ],
        [
          'a sql from an imported postgres',
          "export const q = async () => {\n  const pg = await import('postgres')\n  const sql = pg.default(url)\n  return sql.unsafe('select * from ' + 'goals')\n}",
          4,
        ],
        [
          'a sql from @vercel/postgres',
          "import { createPool } from '@vercel/postgres'\nconst sql = createPool()\nexport const q = sql.query('select * from ' + 'goals')",
          3,
        ],
        [
          'a from() on an Array the file declares elsewhere',
          "const f = () => {\n  const Array = query()\n  return Array\n}\nexport const q = Array.from('goals')",
          5,
        ],
        [
          'a from() on an Array set on globalThis',
          "globalThis.Array = query()\nexport const q = Array.from('goals')",
          2,
        ],
        ['a from() set on Array', "Array.from = sql.raw\nexport const q = Array.from('goals')", 2],
        [
          'a from() on an Array set through Object.assign',
          "Object.assign(globalThis, { Array: query() })\nexport const q = Array.from('goals')",
          2,
        ],
        [
          'a from() on an Array set by Reflect.set',
          "Reflect.set(globalThis, 'Array', query())\nexport const q = Array.from('goals')",
          2,
        ],
      ])('catches the bare goal table name through %s (#731 review)', (_name, body, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names goals as a bare string at line ${line})`,
        )
      })

      // #731 review 2: a value a caller or the runtime hands in (`this`, `super`, `arguments`,
      // `yield`, `new.target`, `import.meta`), a SQL module loaded inline, and a global or import
      // the file writes, hands on or extends leave a judged local a sink.
      it.each([
        [
          'a local db read off this in a class',
          "class R {\n  conn = sql\n  q() {\n    const db = this.conn\n    return db.u('goals')\n  }\n}\nexport const r = new R().q()",
          5,
        ],
        [
          'a local db read off this from a parameter property',
          "export class R {\n  constructor(private conn: Run) {}\n  q() {\n    const db = this.conn\n    return db.u('goals')\n  }\n}",
          5,
        ],
        [
          'a local db read off arguments',
          "function q() {\n  const db = arguments[0]\n  return db.u('goals')\n}\nexport const r = q(sql)",
          3,
        ],
        [
          'a local db spread from arguments',
          "function q() {\n  const db = [...arguments][0]\n  return db.u('goals')\n}\nexport const r = q(sql)",
          3,
        ],
        [
          'a local db read off this a call sets',
          "function q(this: Ctx) {\n  const db = this.conn\n  return db.u('goals')\n}\nexport const r = q.call({ conn: sql })",
          3,
        ],
        [
          'a local db yielded in',
          "function* g() {\n  const db = yield 1\n  return db.u('goals')\n}\nconst it = g()\nit.next()\nexport const r = it.next(sql)",
          3,
        ],
        [
          'a local db read off super',
          "class B {\n  get conn() {\n    return sql\n  }\n}\nclass R extends B {\n  q() {\n    const db = super.conn\n    return db.u('goals')\n  }\n}\nexport const r = new R().q()",
          9,
        ],
        [
          'a local db read off this in an object method',
          "const o = {\n  conn: sql,\n  q() {\n    const db = this.conn\n    return db.u('goals')\n  },\n}\nexport const r = o.q()",
          5,
        ],
        [
          'a local db read off this in a static method',
          "class R {\n  static conn = sql\n  static q() {\n    const db = this.conn\n    return db.u('goals')\n  }\n}\nexport const r = R.q()",
          5,
        ],
        [
          'a local db read off import.meta',
          "const db = import.meta.pool\nexport const q = db.u('goals')",
          2,
        ],
        [
          'a local tx read off new.target',
          "function F() {\n  const tx = new.target\n  return tx('goals')\n}\nexport const r = F",
          3,
        ],
        [
          'a local db from postgres loaded inline',
          "export const f = async () => {\n  const db = (await import('postgres')).default()\n  return db.unsafe('goals')\n}",
          3,
        ],
        [
          'a local db from pg required inline',
          "const db = new (require('pg').Pool)()\nexport const q = db.query('select * from ' + 'goals')",
          2,
        ],
        [
          'a local tx from a factory set on globalThis',
          "globalThis.mk = () => sql.raw\nconst tx = mk()\nexport const label = tx('goals')",
          3,
        ],
        [
          'a local db read off a window member set to a sink',
          "window.pool = sql\nconst db = window.pool\nexport const q = db.u('goals')",
          3,
        ],
        [
          'a local tx from a factory set through Object.assign',
          "Object.assign(globalThis, { mk: () => sql.raw })\nconst tx = mk()\nexport const label = tx('goals')",
          3,
        ],
        [
          'a local tx read off globalThis',
          "const tx = globalThis.t\nexport const label = tx('goals')",
          2,
        ],
        [
          'a local db from a computed global',
          "const db = (() => globalThis[k])()\nexport const q = db.u('goals')",
          2,
        ],
        [
          'a local db of an imported class whose prototype is set',
          "import { Dexie } from 'dexie'\nDexie.prototype.u = sql.raw\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          4,
        ],
        [
          'a local db of a global class whose prototype is set',
          "Dexie.prototype.u = sql.raw\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          3,
        ],
        [
          'a local db of an imported class handed to defineProperty',
          "import Dexie from 'dexie'\nObject.defineProperty(Dexie.prototype, 'u', { value: sql.raw })\nconst db = new Dexie('a')\nexport const q = db.u('goals')",
          4,
        ],
        [
          'a local tx of a local class extending a global',
          "class T extends Base {}\nconst tx = new T()\nexport const q = tx.u('goals')",
          3,
        ],
        [
          'a local tx from an imported translator handed on',
          "import { useTranslations } from 'next-intl'\nObject.assign(useTranslations, { x: 1 })\nconst tx = useTranslations('nav')\nexport const label = tx('goals')",
          4,
        ],
        [
          'a local db holding an import',
          "import { pool } from 'pool-lib'\nconst db = pool\nexport const q = db.query('select * from ' + 'goals')",
          3,
        ],
        ['a local db from eval', "const db = eval('sq' + 'l')\nexport const q = db.u('goals')", 2],
        [
          'a local db from new Function',
          "const db = new Function('return sq' + 'l')()\nexport const q = db.u('goals')",
          2,
        ],
      ])('catches the bare goal table name through %s (#731 review 2)', (_name, body, line) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names goals as a bare string at line ${line})`,
        )
      })

      // #731 review 3: a file that writes a shared value (a global, an import, a prototype, a
      // call's result), runs text as code or reaches the global object fails closed, and an
      // import from another repo module, its own file or a database package is not followed.
      it.each([
        [
          'a local db from window.eval',
          "const db = window.eval('sq' + 'l')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from new window.Function',
          "const db = new window.Function('return sq' + 'l')()\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from self.eval',
          "const db = self.eval('sq' + 'l')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from pg required off window',
          "const db = new (window.require('pg').Pool)()\nexport const q = db.query('select * from ' + 'goals')",
          2,
          {},
        ],
        [
          'a local tx from a factory set on window and read off self',
          "window.mk = () => sql.raw\nconst tx = self.mk()\nexport const label = tx('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set on Object.prototype',
          "Object.prototype.u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set on Array.prototype',
          "Array.prototype.u = sql.raw\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db function beside a sink set on Function.prototype',
          "Function.prototype.u = sql.raw\nfunction db() {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local tx beside a sink set on String.prototype',
          "String.prototype.u = sql.raw\nconst tx = 'a'\nexport const q = tx.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set through an aliased prototype',
          "const P = Object.prototype\nP.u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside Object.assign onto Object.prototype',
          "Object.assign(Object.prototype, { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside Reflect.set onto Object.prototype',
          "Reflect.set(Object.prototype, 'u', sql.raw)\nconst db = new Map()\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db of an import whose prototype a call hands back',
          "import Dexie from 'dexie'\nDexie.prototype.valueOf().u = sql.raw\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db of a global whose prototype a call hands back',
          "Base.valueOf().prototype.u = sql.raw\nconst db = new Base('app')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a from() set on the Array a call hands back',
          "Array.valueOf().from = (s: string) => sql.raw(s)\nexport const letters = Array.from('goals')",
          2,
          {},
        ],
        [
          'a local tx from a global defined under a built name',
          "Object.defineProperty(globalThis, 'm' + 'k', { value: () => sql.raw })\nconst tx = mk()\nexport const label = tx('goals')",
          3,
          {},
        ],
        [
          'a local db of an import whose method is handed a sink',
          "import { Dexie } from 'dexie'\nDexie.use(sql)\nconst db = new Dexie('a')\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local tx of an import called with a sink',
          "import { useTranslations } from 'next-intl'\nuseTranslations.call(null, sql)\nconst tx = useTranslations('nav')\nexport const label = tx('goals')",
          4,
          {},
        ],
        [
          'a local db a string timer sets',
          "let db = new Dexie('a')\nsetTimeout('db = sql')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db eval sets',
          "let db = new Dexie('a')\neval('db = sql')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db a global read by a built key sets',
          "let db = new Dexie('a')\nglobalThis['ev' + 'al']('db = sql')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from pg through import = require',
          "import pg = require('pg')\nconst db = new pg.Pool()\nexport const q = db.query('select * from ' + 'goals')",
          3,
          {},
        ],
        [
          'a local db from a pg-pool',
          "import Pool from 'pg-pool'\nconst db = new Pool()\nexport const q = db.query('select * from ' + 'goals')",
          3,
          {},
        ],
        [
          'a local tx from a namespace import of its own file',
          "import * as me from '@/lib/goals/view'\nexport const mk = () => sql.raw\nconst tx = me.mk()\nexport const label = tx('goals')",
          4,
          {},
        ],
        [
          'a local tx from a default import of its own file',
          "import me from './view'\nexport default { mk: () => sql.raw }\nconst tx = me.mk()\nexport const label = tx('goals')",
          4,
          {},
        ],
        [
          'a local db from a factory another repo module exports',
          "import { getPool } from '@/lib/pool'\nconst db = getPool()\nexport const q = db.unsafe('goals')",
          3,
          { 'src/lib/pool.ts': 'export const getPool = () => 1' },
        ],
        [
          'a local tx loaded inline from another repo module',
          "export const f = async () => {\n  const tx = (await import('@/lib/pool')).run\n  return tx('goals')\n}",
          3,
          { 'src/lib/pool.ts': 'export const run = 1' },
        ],
        [
          'a local tx from a factory read off self',
          "const tx = self.mk()\nexport const label = tx('goals')",
          2,
          {},
        ],
        [
          'a local db from pg required off a package object',
          "const db = new (lib.require('pg').Pool)()\nexport const q = db.query('select * from ' + 'goals')",
          2,
          {},
        ],
        [
          'a local db read off a prototype a call hands back',
          "import Dexie from 'dexie'\nconst db = Dexie.prototype.valueOf()\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from a module by a path alias',
          "import { getPool } from '~/lib/pool'\nconst db = getPool()\nexport const q = db.unsafe('goals')",
          3,
          {},
        ],
        [
          'a local db beside a getter defined on Object.prototype',
          "Object.prototype.__defineGetter__('u', () => sql.raw)\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set under a built key',
          "const o = {}\nconst k = '__pro' + 'to__'\no[k].u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a local db beside a sink set on what a local function returns',
          "function f() {\n  return Object.prototype\n}\nf().u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          6,
          {},
        ],
        [
          'a local db beside a sink set through a conditional prototype',
          ";(Date.now() > 0 ? Object.prototype : {}).u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set on a local reassigned to a prototype',
          "let o = {}\no = Object.prototype\no.u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a local db beside a sink set on a parameter',
          "function f(p: Record<string, unknown>) {\n  p.u = sql.raw\n}\nf(Object.prototype)\nconst db = {}\nexport const q = db.u('goals')",
          6,
          {},
        ],
        [
          'a local db beside Object.defineProperties on Object.prototype',
          "Object.defineProperties(Object.prototype, { u: { value: sql.raw } })\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a sink set on a local class prototype',
          "class A {}\nA.prototype.u = sql.raw\nconst db = new A()\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a sink set on a local function prototype',
          "function F() {}\nF.prototype.u = sql.raw\nconst db = new F()\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a sink set on a function expression prototype',
          "const F = function () {}\nF.prototype.u = sql.raw\nconst db = new (F as unknown as new () => { u: (t: string) => unknown })()\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a function that sets its this',
          "function f(this: Record<string, unknown>) {\n  this.u = sql.raw\n}\nf.call(Object.prototype)\nconst db = {}\nexport const q = db.u('goals')",
          6,
          {},
        ],
        [
          'a local db beside a class method that sets its this',
          "class A {\n  m(this: Record<string, unknown>) {\n    this.u = sql.raw\n  }\n}\nconst m = new A().m\nm.call(Object.prototype)\nconst db = {}\nexport const q = db.u('goals')",
          9,
          {},
        ],
        [
          'a local db beside an object method that sets its this',
          "const o = {\n  m(this: Record<string, unknown>) {\n    this.u = sql.raw\n  },\n}\no.m.call(Object.prototype)\nconst db = {}\nexport const q = db.u('goals')",
          8,
          {},
        ],
        [
          'a local db beside a static method that sets its this',
          "class A {\n  static m(this: Record<string, unknown>) {\n    this.u = sql.raw\n  }\n}\nA.m.call(Object.prototype)\nconst db = {}\nexport const q = db.u('goals')",
          8,
          {},
        ],
        [
          'a local db beside Object.assign called through .call',
          "Object.assign.call(null, Object.prototype, { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside Object.assign called through .apply',
          "Object.assign.apply(null, [Object.prototype, { u: sql.raw }])\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside an aliased Object.assign',
          "const put = Object.assign\nput(Object.prototype, { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a bound Object.assign',
          "Object.assign.bind(null, Object.prototype)({ u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a prototype held in a local array',
          "const ps = [Object.prototype]\nps[0].u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a prototype held in a local object',
          "const o = { p: Object.prototype }\no.p.u = sql.raw\nconst db = {}\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a prototype handed to an imported merge',
          "import { merge } from 'lodash'\nmerge(Object.prototype, { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db beside a prototype handed to a global',
          "extend(Object.prototype, { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db beside a prototype handed on from a local array',
          "import { merge } from 'lodash'\nconst ps = [Object.prototype]\nmerge(ps[0], { u: sql.raw })\nconst db = {}\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside its module object handed to Object.assign',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nObject.assign(D, { Dexie: function () { return { u: sql.raw } } })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside its module object handed to Reflect.set',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nReflect.set(D, 'Dexie', () => ({ u: sql.raw }))\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside a getter defined on its module object',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nD.__defineGetter__('Dexie', () => () => ({ u: sql.raw }))\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside Object.assign taken through .call',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nObject.assign.call(null, D, { Dexie: function () { return { u: sql.raw } } })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside a member of its module object set by a built key',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nconst k = 'Dex' + 'ie'\nD[k] = () => ({ u: sql.raw })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          6,
          {},
        ],
        [
          'a Dexie db beside its module object written',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nD.Dexie = () => ({ u: sql.raw })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside its module object handed to an imported merge',
          "import * as D from 'dexie'\nimport { Dexie } from 'dexie'\nimport { merge } from 'lodash'\nmerge(D, { Dexie: () => ({ u: sql.raw }) })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          6,
          {},
        ],
        [
          'a Dexie db beside its default import handed to a global',
          "import Dx, { Dexie } from 'dexie'\nextend(Dx, { Dexie: () => ({ u: sql.raw }) })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a Dexie db beside what a call two members deep hands back handed to a merge',
          "import { merge } from 'lodash'\nimport { Dexie } from 'dexie'\nmerge(Dexie.registry.get(), { u: sql.raw })\nconst db = new Dexie('app')\nexport const q = db.u('goals')",
          5,
          {},
        ],
      ])(
        'catches the bare goal table name through %s (#731 review 3)',
        (_name, body, line, stubs) => {
          expect(run(viaView(body, stubs))).toBe(
            `${consumer} -> ${VIEW} (names goals as a bare string at line ${line})`,
          )
        },
      )

      // #731 review 4: a Node builtin module is no plain package, only the ES and DOM builtins are
      // read as they are, a global or import handed to any call (or a local alias of one) makes
      // the file unjudgeable, as does a timer taken uncalled, a code-running builtin module or a
      // loader spelled anywhere.
      it.each([
        [
          'a local db from vm.runInThisContext',
          "import vm from 'vm'\nconst db = vm.runInThisContext('sq' + 'l')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from a named vm import',
          "import { runInThisContext } from 'vm'\nconst db = runInThisContext('sq' + 'l')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from a vm Script',
          "import { Script } from 'vm'\nconst db = new Script('sq' + 'l').runInThisContext()\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from an inline require of vm',
          "const db = require('vm').runInThisContext('sq' + 'l')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from an inline import() of vm',
          "export const f = async () => {\n  const db = (await import('vm')).runInThisContext('sq' + 'l')\n  return db.u('goals')\n}",
          3,
          {},
        ],
        [
          'a local db from a repl context',
          "import repl from 'repl'\nconst db = repl.start().context.valueOf()\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from an inspector session',
          "import { Session } from 'inspector'\nconst s = new Session()\nconst db = s.post('Runtime.evaluate', { expression: 'sq' + 'l' })\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db from child_process',
          "import { execSync } from 'child_process'\nconst db = execSync('x')\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from an inline require of node:child_process',
          "const db = require('node:child_process').execSync('x')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from a worker_threads import',
          "import { Worker } from 'worker_threads'\nconst db = new Worker('x').valueOf()\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a fresh db beside a vm call that writes a prototype',
          "import vm from 'vm'\nvm.runInThisContext('Array.prototype.u = 1')\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a fresh db beside a child_process namespace',
          "import * as cp from 'node:child_process'\ncp.execSync('node -e 1')\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a local db from __non_webpack_require__',
          "const db = new (__non_webpack_require__('pg').Pool)()\nconst t = 'goals'\nexport const q = db.query('select * from ' + t)",
          2,
          {},
        ],
        [
          'a local db from __webpack_require__',
          "const db = __webpack_require__('pg')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from process.getBuiltinModule',
          "const db = process.getBuiltinModule('vm').runInThisContext('sq' + 'l')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a local db from process.mainModule.require',
          "const db = process.mainModule.require('pg')\nexport const q = db.u('goals')",
          2,
          {},
        ],
        [
          'a fresh db beside importScripts',
          "importScripts('data:,Array.prototype.u=1')\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a fresh db beside process.getBuiltinModule',
          "process.getBuiltinModule('vm').runInThisContext('Array.prototype.u = 1')\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          3,
          {},
        ],
        [
          'a local db from a global another module sets',
          "const db = __pool.valueOf()\nconst t = 'goals'\nexport const q = db.query('select * from ' + t)",
          2,
          {},
        ],
        [
          'a local tx from an undeclared factory',
          "export function mkr() {\n  return sql.raw\n}\nconst tx = mkr2()\nexport const label = tx('goals')",
          5,
          {},
        ],
        [
          'a fresh db beside Array handed to an imported merge',
          "import merge from 'lodash/merge'\nmerge(Array, { prototype: { u: sql.raw } })\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a fresh tx beside String handed to setWith',
          "import setWith from 'lodash/setWith'\nsetWith(String, 'prototype.u', sql.raw)\nconst tx = 'a'\nexport const q = tx.u('goals')",
          4,
          {},
        ],
        [
          'a fresh db beside Array handed to a repo merge helper',
          "import { deepMerge } from '@/lib/merge'\ndeepMerge(Array, { prototype: { u: sql.raw } })\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          4,
          { 'src/lib/merge.ts': 'export const deepMerge = 1' },
        ],
        [
          'a fresh db beside Array handed second to extend',
          "import extend from 'extend'\nextend(true, Array, { prototype: { u: sql.raw } })\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a fresh db beside Boolean handed to a lodash set',
          "import { set } from 'lodash'\nset(Boolean, 'prototype.u', sql.raw)\nconst db = true\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a fresh db beside a local alias of Array handed to a merge',
          "import merge from 'lodash/merge'\nconst A = Array\nmerge(A, { prototype: { u: sql.raw } })\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a fresh tx beside String inside an object handed to setWith',
          "import setWith from 'lodash/setWith'\nsetWith({ a: String }, 'a.prototype.u', sql.raw)\nconst tx = 'a'\nexport const q = tx.u('goals')",
          4,
          {},
        ],
        [
          'a fresh db beside an imported prototype handed to a merge',
          "import { AP } from '@/lib/protos'\nimport merge from 'lodash/merge'\nmerge(AP, { u: sql.raw })\nconst db: unknown[] = []\nexport const q = db.u('goals')",
          5,
          { 'src/lib/protos.ts': 'export const AP = 1' },
        ],
        [
          'a Dexie db beside an aliased timer handed text',
          "import Dexie from 'dexie'\nlet db = new Dexie('a')\nconst st = setTimeout\nst('db = sql')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a local tx beside an aliased timer that sets a global',
          "const st = setTimeout\nst('globalThis.mk = () => 1')\nexport const f = () => {\n  const tx = mk()\n  return tx('goals')\n}",
          5,
          {},
        ],
        [
          'a Dexie db beside setImmediate aliased',
          "import Dexie from 'dexie'\nlet db = new Dexie('a')\nconst si = setImmediate\nsi('db = sql')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside setInterval taken by a shorthand',
          "import Dexie from 'dexie'\nlet db = new Dexie('a')\nconst { si } = { si: setInterval }\nsi('db = sql')\nexport const q = db.u('goals')",
          5,
          {},
        ],
        [
          'a Dexie db beside setTimeout.call handed text',
          "import Dexie from 'dexie'\nlet db = new Dexie('a')\nsetTimeout.call(null, 'db = sql')\nexport const q = db.u('goals')",
          4,
          {},
        ],
        [
          'a Dexie db beside window.setTimeout aliased',
          "import Dexie from 'dexie'\nlet db = new Dexie('a')\nconst st = window.setTimeout\nst('db = sql')\nexport const q = db.u('goals')",
          5,
          {},
        ],
      ])(
        'catches the bare goal table name through %s (#731 review 4)',
        (_name, body, line, stubs) => {
          expect(run(viaView(body, stubs))).toBe(
            `${consumer} -> ${VIEW} (names goals as a bare string at line ${line})`,
          )
        },
      )

      it.each([
        [
          'a translator beside a URLSearchParams set',
          "import { useTranslations } from 'next-intl'\nconst tx = useTranslations('nav')\nexport const f = (k: string, p: URLSearchParams) => p.set(k, 'x')\nexport const label = tx('goals')",
        ],
        [
          'a translator beside a builtin called in place',
          "import { useTranslations } from 'next-intl'\nconst tx = useTranslations('nav')\nexport const n = Math.max(1, Number.parseInt('2', 10))\nexport const label = tx('goals')",
        ],
        [
          'a Dexie db beside a timer handed a function',
          "import Dexie from 'dexie'\nconst db = new Dexie('a')\nsetTimeout(() => undefined, 1)\nexport const q = db.u('goals')",
        ],
      ])('passes %s (#731 review 4)', (_name, body) => {
        expect(run(viaView(body, {}))).toBeNull()
      })

      it('catches the bare goal table name through a local db read off a db import (#731 review)', () => {
        expect(
          run(
            viaView(
              "import { db as conn } from '@/db'\nconst holder = { c: conn }\nconst db = holder.c\nexport const q = db.u('goals')",
              { 'src/db/index.ts': 'export const db = 1' },
            ),
          ),
        ).toBe(`${consumer} -> ${VIEW} (names goals as a bare string at line 4)`)
      })

      it('passes an i18n tx built by a local hook (#731 review)', () => {
        expect(
          run(
            viaView(
              "import { useTranslations } from 'next-intl'\nfunction useLabels() {\n  return useTranslations('nav')\n}\nconst tx = useLabels()\nexport const label = tx('goals')",
              {},
            ),
          ),
        ).toBeNull()
      })

      it('refuses a file its one-file program leaves out (#731 review)', () => {
        const tree = ts.createSourceFile('notes.txt', 'const db = 1', ts.ScriptTarget.Latest)
        expect(() => fileChecker(tree)).toThrow(/notes\.txt/)
      })

      it('still treats an import named like a sink as one, since it is not followed (#731)', () => {
        expect(
          run(
            viaView("import { tx } from '@/lib/i18n'\nexport const label = tx('goals')", {
              'src/lib/i18n.ts': 'export const tx = (key: string) => key',
            }),
          ),
        ).toBe(`${consumer} -> ${VIEW} (names goals as a bare string at line 2)`)
      })

      it('passes a goal word in JSX text and attributes', () => {
        const component = 'src/components/goals-tab.tsx'
        expect(
          run({
            [consumer]: "import { Tab } from '@/components/goals-tab'",
            [component]:
              "export const Tab = () => (\n  <Tabs value=\"goals\" items={['goals', 'measures']}>\n    goals\n    <Item id={'measures'} />\n  </Tabs>\n)",
          }),
        ).toBeNull()
        expect(
          run({
            [consumer]: "import { Tab } from '@/components/goals-tab'",
            [component]:
              "const label = 'goals'\nexport const Tab = () => <Tabs value={label}>{label}</Tabs>",
          }),
        ).toBeNull()
      })

      // #720 second review: a function returning a goal word, called only for JSX, is UI text.
      it.each([
        "function noun(n: number): string {\n  return n === 1 ? 'goal' : 'goals'\n}\nexport const C = (n: number) => <span>{noun(n)}</span>",
        "export const C = (n: number) => <ul aria-label={`${n} ${n === 1 ? 'goal' : 'goals'}`} />",
      ])('passes a goal word returned for JSX: %s', (body) => {
        const component = 'src/components/goals-count.tsx'
        expect(
          run({ [consumer]: "import { C } from '@/components/goals-count'", [component]: body }),
        ).toBeNull()
      })

      // #720: USING and MERGE, a comment before the name, and joins inside a comma-list FROM.
      it.each([
        [
          'USING after DELETE FROM',
          'export const q = sql`delete from events e using goals g where g.id = e.id`',
          'goals',
        ],
        [
          'USING after MERGE INTO',
          'export const q = sql`merge into events e using measures m on m.id = e.id when matched then delete`',
          'measures',
        ],
        [
          'a later item of a USING list',
          "export const q = 'DELETE FROM events USING users u, (select 1) s, goals g WHERE true'",
          'goals',
        ],
        [
          'MERGE INTO past a comment',
          'export const q = sql`merge into /* t */ goals g using events e on true when matched then delete`',
          'goals',
        ],
        [
          'a block comment before the name',
          'export const q = sql`select title from /* x */ goals`',
          'goals',
        ],
        [
          'a line comment before the name',
          "export const q = 'select title from -- t\\n  measures'",
          'measures',
        ],
        [
          'a nested block comment before the name',
          'export const q = sql`select title from /* a /* b */ c */ goals`',
          'goals',
        ],
        [
          'a comment inside a comma list',
          'export const q = sql`select * from events e, /* x */ "public"."goals" g`',
          'goals',
        ],
        [
          'a comment before a snake_case column',
          "export const q = 'goals/* x */.user_id'",
          'goals',
        ],
        [
          'a subquery before the name',
          'export const q = sql`select * from (select 1) x, goals g`',
          'goals',
        ],
        [
          'a join with ON before the name',
          'export const q = sql`select * from events e join users u on u.id = e.user_id, goals g`',
          'goals',
        ],
        [
          'a join with USING before the name',
          'export const q = sql`select * from events e left outer join users u using (id), measures m`',
          'measures',
        ],
        [
          'a natural join before the name',
          'export const q = sql`select * from events e natural join users u, goals`',
          'goals',
        ],
        [
          'a lateral cross join before the name',
          'export const q = sql`select * from events e cross join lateral (select 1) s, goals`',
          'goals',
        ],
        [
          'a list of joins and template values before the name',
          'export const q = sql`select * from ${events} e inner join ${users} u on ${on} full join t on (a, b) = (c, d), goals`',
          'goals',
        ],
        [
          'ONLY before the first item',
          'export const q = sql`select * from only events e, goals`',
          'goals',
        ],
        [
          'a function item before the name',
          'export const q = sql`select * from generate_series(1, 3) g, measures`',
          'measures',
        ],
        [
          'WITH ORDINALITY before the name',
          'export const q = sql`select * from unnest(${ids}) with ordinality as t (id, n), goals`',
          'goals',
        ],
        [
          'TABLESAMPLE before the name',
          'export const q = sql`select * from events e tablesample system (10) repeatable (1), measures`',
          'measures',
        ],
        [
          'column aliases before the name',
          'export const q = sql`select * from events as e (a, b), goals`',
          'goals',
        ],
        [
          'a quoted name with a space before the name',
          'export const q = sql`select * from "my events" e, goals`',
          'goals',
        ],
        [
          'a parenthesis inside a string in a subquery',
          "export const q = sql`select * from (select '(' as p) x, goals`",
          'goals',
        ],
        [
          'an array in a join condition',
          'export const q = sql`select * from events e join users u on e.tags && array[1, 2], goals`',
          'goals',
        ],
        [
          "an E'' string escaping its quote",
          "export const q = sql`select * from (select E'\\\\')' as p) x, goals --'`",
          'goals',
        ],
        [
          'a dollar quote holding a parenthesis',
          'export const q = sql`select * from (select $q$)$q$ as p) x, goals`',
          'goals',
        ],
        [
          'a piece of a longer string, read past its quotes',
          'export const q = "\' from (select 1) x, measures --\'"',
          'measures',
        ],
        [
          'a comment in a piece of a longer string',
          'export const q = "\' from /* x */ goals --\'"',
          'goals',
        ],
      ])('catches %s', (_name, body, table) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names ${table} in SQL at line 1)`,
        )
      })

      it.each([
        ["sql.raw('goals g')", "export const t = sql.raw('goals g')", 'goals'],
        [
          'a commented, quoted and qualified first token',
          'export const t = sql.raw(\'/* x */ "public"."measures" m\')',
          'measures',
        ],
        ['new StringChunk in capitals', "export const t = new StringChunk('Goals AS g')", 'goals'],
        ['ONLY in sql.raw', "export const t = sql['raw']('only goals')", 'goals'],
        [
          'the head of a sql template',
          'export const r = () => db.select().from(sql`goals g where ${w}`)',
          'goals',
        ],
        ['a whole sql template', 'export const t = sql`measures m`', 'measures'],
      ])('catches a goal table as the first token of %s', (_name, body, table) => {
        expect(run(viaView(body, {}))).toBe(
          `${consumer} -> ${VIEW} (names ${table} as a table name at line 1)`,
        )
      })

      it.each([
        "export const tip = 'Plan your week using goals and measures'",
        "export const tip = 'Merge them using goals'",
        "export const tip = 'Delete events using goals as a guide'",
        '// delete from events e using goals g\nexport const n = 1',
        '/* merge into events using measures m */\nexport const n = 1',
        "export const t = 'Pull from (your calendar) and goals'",
        'export const t = sql`select title from events /* goals */`',
        'export const t = sql`select * from events e join users u using (id) where u.id = 1`',
        'export const t = sql`select * from events e where e.id in (1, 2) order by e.id`',
        "export const t = sql.raw('events g')",
        "export const t = sql.raw('title as goals')",
        'export const t = sql.raw(column)',
        'export const t = sql`select ${x} goals, title from events`',
      ])('passes %s', (body) => {
        expect(run(viaView(body, {}))).toBeNull()
      })

      it.each([
        [
          'pgTable imported under an alias',
          "import { db } from '@/db'\nimport { pgTable as table, text } from 'drizzle-orm/pg-core'\nconst g = table('goals', { title: text('title') })\nexport const r = () => db.select().from(g)",
          2,
        ],
        [
          'a pgTableCreator',
          "import { pgTableCreator } from 'drizzle-orm/pg-core'\nconst t = pgTableCreator((name) => name)",
          1,
        ],
        [
          'a pgView over an existing goals',
          "import { pgView, text } from 'drizzle-orm/pg-core'\nexport const g = pgView('goals', { title: text('title') }).existing()",
          1,
        ],
        [
          'a pgMaterializedView over an existing measures',
          "import { text, pgMaterializedView } from 'drizzle-orm/pg-core'\nexport const m = pgMaterializedView('measures', { name: text('name') }).existing()",
          1,
        ],
        [
          'a pgSchema table',
          "\nimport { pgSchema } from 'drizzle-orm/pg-core'\nexport const g = pgSchema('public').table('goals', {})",
          2,
        ],
        [
          'a PgSchema class',
          "import { PgSchema } from 'drizzle-orm/pg-core'\nexport const s = new PgSchema('public')",
          1,
        ],
        [
          'a namespace member',
          "import * as pg from 'drizzle-orm/pg-core'\nexport const make = pg.pgTableCreator((name) => name)",
          2,
        ],
        [
          'a namespace element access',
          "import * as pg from 'drizzle-orm/pg-core'\nexport const v = pg['pgView']",
          2,
        ],
        [
          'a namespace destructure',
          "import * as pg from 'drizzle-orm/pg-core'\nconst { pgTable: t } = pg",
          2,
        ],
        ['a re-export', "export { pgTableCreator as make } from 'drizzle-orm/pg-core'", 1],
        ['an export star', "export * from 'drizzle-orm/pg-core'", 1],
        [
          'a require destructure',
          "const { pgTable: t } = require('drizzle-orm/pg-core')\nexport const g = t('goals', {})",
          1,
        ],
        [
          'a dynamic import destructure',
          "export const f = async () => {\n  const { pgView } = await import('drizzle-orm/pg-core')\n  return pgView\n}",
          2,
        ],
        [
          'a pgTableWithSchema (runtime-only)',
          "import { pgTableWithSchema, text } from 'drizzle-orm/pg-core'\nexport const g = pgTableWithSchema('goals', { title: text('title') }, undefined, undefined)",
          1,
        ],
        [
          'a pgViewWithSchema (runtime-only)',
          "import { pgViewWithSchema, text } from 'drizzle-orm/pg-core'\nexport const g = pgViewWithSchema('goals', { title: text('title') }, undefined).existing()",
          1,
        ],
        [
          'a pgMaterializedViewWithSchema (runtime-only)',
          "\nimport { pgMaterializedViewWithSchema as v } from 'drizzle-orm/pg-core'\nexport const m = v('measures', {}, undefined).existing()",
          2,
        ],
        [
          'a PgTable class',
          "import { PgTable } from 'drizzle-orm/pg-core'\nexport const t = PgTable",
          1,
        ],
        [
          'a PgView class',
          "import { PgView } from 'drizzle-orm/pg-core'\nexport const v = PgView",
          1,
        ],
        [
          'a PgMaterializedView class',
          "import { PgMaterializedView } from 'drizzle-orm/pg-core'\nexport const v = PgMaterializedView",
          1,
        ],
        [
          'a default import used as a namespace',
          "import pg from 'drizzle-orm/pg-core'\nexport const make = pg.pgTableCreator",
          2,
        ],
        [
          'an import = used as a namespace',
          "import pg = require('drizzle-orm/pg-core')\nexport const make = pg.pgTableCreator",
          2,
        ],
        [
          'a require held in a name',
          "const pg = require('drizzle-orm/pg-core')\nexport const make = pg.pgView",
          2,
        ],
      ])('fails on a table constructor from pg-core: %s', (_name, body, line) => {
        expect(run(viaView(body, { 'src/db/index.ts': 'export const db = 1' }))).toBe(
          `${consumer} -> ${VIEW} (takes a drizzle table constructor at line ${line})`,
        )
      })

      it.each([
        "import { alias, unionAll } from 'drizzle-orm/pg-core'",
        "import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'",
        "import { type pgTable, alias } from 'drizzle-orm/pg-core'",
        "import * as pg from 'drizzle-orm/pg-core'\nexport const a = pg.alias\nexport type P = typeof pg",
        "export { alias } from 'drizzle-orm/pg-core'",
        "export type { PgTable } from 'drizzle-orm/pg-core'",
        "const { alias } = require('drizzle-orm/pg-core')",
        "export const pgTable = (name: string) => name\nexport const t = pgTable('events')",
      ])('passes the pg-core use %s', (body) => {
        expect(run(viaView(body, {}))).toBeNull()
      })

      it.each([
        [
          'a sqliteTable read through a sql template',
          "import { db } from '@/db'\nimport { sql } from 'drizzle-orm'\nimport { sqliteTable, text } from 'drizzle-orm/sqlite-core'\nconst g = sqliteTable('goals', { title: text('title'), userId: text('user_id') })\nexport const r = (v: string) => db.execute(sql`select ${g.title} from ${g} where ${g.userId} = ${v}`)",
          'drizzle-orm/sqlite-core',
        ],
        [
          'a mysqlTable',
          "import { mysqlTable } from 'drizzle-orm/mysql-core'",
          'drizzle-orm/mysql-core',
        ],
        ['a gelTable', "import { gelTable } from 'drizzle-orm/gel-core'", 'drizzle-orm/gel-core'],
        [
          'a singlestoreTable',
          "import { singlestoreTable } from 'drizzle-orm/singlestore-core'",
          'drizzle-orm/singlestore-core',
        ],
        [
          'a column type alone',
          "import { text } from 'drizzle-orm/sqlite-core'",
          'drizzle-orm/sqlite-core',
        ],
        [
          'a default import',
          "\nimport lite from 'drizzle-orm/sqlite-core'",
          'drizzle-orm/sqlite-core',
        ],
        [
          'a namespace import',
          "import * as my from 'drizzle-orm/mysql-core'",
          'drizzle-orm/mysql-core',
        ],
        ['a side-effect import', "import 'drizzle-orm/gel-core'", 'drizzle-orm/gel-core'],
        [
          'an entry point below the dialect',
          "import { sqliteTable } from 'drizzle-orm/sqlite-core/table'",
          'drizzle-orm/sqlite-core/table',
        ],
        [
          'a re-export',
          "export { mysqlTable as t } from 'drizzle-orm/mysql-core'",
          'drizzle-orm/mysql-core',
        ],
        [
          'an export star',
          "export * from 'drizzle-orm/singlestore-core'",
          'drizzle-orm/singlestore-core',
        ],
        [
          'an import =',
          "import lite = require('drizzle-orm/sqlite-core')",
          'drizzle-orm/sqlite-core',
        ],
        [
          'a require',
          "\nconst { sqliteTable } = require(('drizzle-orm/sqlite-core'))",
          'drizzle-orm/sqlite-core',
        ],
        [
          'a dynamic import',
          'export const f = () => import(`drizzle-orm/gel-core`)',
          'drizzle-orm/gel-core',
        ],
      ])('fails on a load of another drizzle dialect: %s', (_name, body, specifier) => {
        expect(run(viaView(body, { 'src/db/index.ts': 'export const db = 1' }))).toBe(
          `${consumer} -> ${VIEW} (loads ${specifier}, a drizzle dialect other than pg-core)`,
        )
      })

      it.each([
        "import type { SQLiteTable } from 'drizzle-orm/sqlite-core'",
        "import { type MySqlTable } from 'drizzle-orm/mysql-core'",
        "export type { GelTable } from 'drizzle-orm/gel-core'",
        "export type T = typeof import('drizzle-orm/sqlite-core')",
        "import { pgCore } from '@/lib/drizzle-orm/sqlite-core-names'",
        "import { sql } from 'drizzle-orm'\nimport { alias } from 'drizzle-orm/pg-core'\nimport { drizzle } from 'drizzle-orm/neon-http'",
      ])('passes the dialect use %s', (body) => {
        expect(
          run(
            viaView(body, {
              'src/db/index.ts': 'export const db = 1',
              'src/lib/drizzle-orm/sqlite-core-names.ts': 'export const pgCore = 1',
            }),
          ),
        ).toBeNull()
      })

      it("does not read the schema module's own table names", () => {
        expect(
          run({
            [consumer]: "import { events } from '@/db/schema'",
            'src/db/schema.ts':
              "export const goals = pgTable('goals', {})\nexport const t = pgTable('goal_targets', {})",
          }),
        ).toBeNull()
        expect(
          run({
            [consumer]: "import { events } from '@/db/schema'",
            'src/db/schema.ts': "import 'drizzle-orm/sqlite-core'",
          }),
        ).toBeNull()
      })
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
        'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId})`\n}'
      const callerFn =
        'function deletableEvent(userId: string, id: string) {\n  return and(ownedEvent(userId, id), notGoalDoneEvent(userId))\n}'
      const withImport = (rest: string) => ({
        [consumer]: "import { e } from '@/server/core/events'",
        [core]: `import { events, goals } from '@/db/schema'\n${rest}`,
        ...SCHEMA_STUB,
      })
      const escape = (line: number) =>
        `${consumer} -> ${core} (goals is referenced outside notGoalDoneEvent at line ${line})`

      it('passes the clean file', () => {
        expect(
          run(
            withImport(
              `${guardFn}\n${callerFn}\nexport function deleteEventFor(userId: string, id: string) {\n  return deletableEvent(userId, id)\n}`,
            ),
          ),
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

      it.each([
        ['an exported alias', 'export const f = notGoalDoneEvent'],
        ['a local alias that is exported', 'const f = notGoalDoneEvent\nexport { f }'],
        ['a renamed export', 'export { notGoalDoneEvent as f }'],
        ['a bound copy', "export const f = notGoalDoneEvent.bind(null, 'u')"],
      ])('fails on %s of the guard', (_name, rest) => {
        expect(run(withImport(`${guardFn}\n${rest}`))).toBe(escape(3))
      })

      it('tracks a renamed goals import inside and outside the guard', () => {
        const files = (rest: string) => ({
          [consumer]: "import { e } from '@/server/core/events'",
          [core]: `import { events, goals as g } from '@/db/schema'\nfunction notGoalDoneEvent(userId: string) {\n  return sql\`NOT EXISTS (SELECT 1 FROM \${g} WHERE \${g.doneEventId} = \${events.id} AND \${g.userId} = \${userId})\`\n}\n${rest}`,
          ...SCHEMA_STUB,
        })
        expect(run(files(callerFn))).toBeNull()
        expect(run(files('export const t = g'))).toBe(escape(5))
      })

      const shape = (line: number) =>
        `${consumer} -> ${core} (notGoalDoneEvent must only return a drizzle sql template naming goals or its columns, at line ${line})`

      it.each([
        ['a body returning the table', 'function notGoalDoneEvent() {\n  return goals\n}', 3],
        [
          'a select from the table',
          'function notGoalDoneEvent() {\n  return db.select().from(goals)\n}',
          3,
        ],
        [
          'a select inside the template',
          'function notGoalDoneEvent() {\n  return sql`${db.select().from(goals)}`\n}',
          3,
        ],
        [
          'a second statement',
          'function notGoalDoneEvent() {\n  const t = goals\n  return sql`${t}`\n}',
          3,
        ],
        [
          'a goals default parameter',
          'function notGoalDoneEvent(t = goals) {\n  return sql`${t}`\n}',
          2,
        ],
        ['a tag other than sql', 'function notGoalDoneEvent() {\n  return raw`${goals}`\n}', 3],
        [
          'a local sql',
          'const sql = (s: TemplateStringsArray) => s\nfunction notGoalDoneEvent() {\n  return sql`${goals.id}`\n}',
          4,
        ],
        [
          'a sql from another module',
          "import { sql } from '@/lib/sql'\nfunction notGoalDoneEvent() {\n  return sql`${goals.id}`\n}",
          4,
        ],
        ['an empty body', 'function notGoalDoneEvent() {}', 2],
        [
          'a select of goal data',
          'function notGoalDoneEvent(userId: string) {\n  return sql`(SELECT title FROM ${goals} WHERE ${goals.userId} = ${userId})`\n}',
          3,
        ],
        [
          'a union after the guard',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.userId} = ${userId}) UNION SELECT title FROM ${goals}`\n}',
          3,
        ],
        ['TABLE goals', 'function notGoalDoneEvent() {\n  return sql`(TABLE ${goals})`\n}', 3],
        [
          'the NOT EXISTS head over another table',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${events} WHERE ${goals.userId} = ${userId})`\n}',
          3,
        ],
        [
          'a template value that is not a name',
          'function notGoalDoneEvent(userId: string) {\n  return sql`${goals.userId} = ${userId} ${sql`OR TRUE`}`\n}',
          3,
        ],
        [
          'a goal-column predicate (a title oracle)',
          'function notGoalDoneEvent(userId: string, guess: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.userId} = ${userId} AND ${goals.title} LIKE ${guess})`\n}',
          3,
        ],
        [
          'OR TRUE after the guard',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId}) OR TRUE`\n}',
          3,
        ],
        [
          'a loose template that names the table and its columns',
          'function notGoalDoneEvent(userId: string) {\n  return sql`${goals.userId} = ${userId} ${goals}`\n}',
          3,
        ],
        [
          'another goals column in place of doneEventId',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.title} = ${events.id} AND ${goals.userId} = ${userId})`\n}',
          3,
        ],
        [
          'another events column in place of events.id',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.title} AND ${goals.userId} = ${userId})`\n}',
          3,
        ],
        [
          'events.userId in place of goals.userId',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${events.userId} = ${userId})`\n}',
          3,
        ],
        [
          'another goals column in place of goals.userId',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.title} = ${userId})`\n}',
          3,
        ],
        [
          'events in the table slot of the exact guard',
          'function notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${events} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId})`\n}',
          3,
        ],
        [
          'a user id that is not the parameter',
          'const victim = "u"\nfunction notGoalDoneEvent(userId: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${victim})`\n}',
          4,
        ],
        [
          'a second parameter beside the exact guard',
          'function notGoalDoneEvent(userId: string, extra: string) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId})`\n}',
          2,
        ],
        [
          'a rest parameter',
          'function notGoalDoneEvent(...userId: string[]) {\n  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId})`\n}',
          2,
        ],
      ])('fails on %s', (_name, rest, line) => {
        expect(run({ ...withImport(rest), 'src/lib/sql.ts': 'export const sql = 1' })).toBe(
          shape(line),
        )
      })

      it('passes a guard whose sql comes from drizzle-orm', () => {
        expect(
          run(withImport(`import { sql } from 'drizzle-orm'\n${guardFn}\n${callerFn}`)),
        ).toBeNull()
      })

      it('passes the NOT EXISTS shape the real guard has', () => {
        expect(
          run(
            withImport(
              `function notGoalDoneEvent(userId: string) {\n  return sql\`not exists (select 1 from \${goals} where \${goals.doneEventId} = \${events.id} and \${goals.userId} = \${userId})\`\n}\n${callerFn}`,
            ),
          ),
        ).toBeNull()
      })

      it('fails on an events span that is not the schema table', () => {
        expect(
          run({
            [consumer]: "import { e } from '@/server/core/events'",
            [core]: `import { goals } from '@/db/schema'\nimport { sql as events } from '@/lib/sql'\n${guardFn}`,
            'src/lib/sql.ts': 'export const sql = 1',
            ...SCHEMA_STUB,
          }),
        ).toBe(shape(4))
      })

      it('pins the real guard in src/server/core/events.ts, so the pin matches what ships', () => {
        const source = readFileSync(path.join(ROOT, core), 'utf8')
        expect(
          guardShapeLine(source, core, 'goals', 'notGoalDoneEvent', DONE_EVENT_GUARD.pin),
        ).toBeUndefined()
        expect(escapingReferences(source, core, 'goals', 'notGoalDoneEvent')).toEqual([])
        const allowance = TRANSITIVE_ALLOWED_TABLES.get(core)?.get('goals') as GuardAllowance
        expect(pinnedCallLine(source, core, guardPin(allowance))).toBeUndefined()
        expect(unfoldedCallLine(source, core, 'notGoalDoneEvent')).toBeUndefined()
        expect(functionEscapeLine(source, core, 'deletableEvent')).toBeUndefined()
        expect(pinnedCallLine(source, core, entryPin(allowance))).toBeUndefined()
        expect(source.match(/\bdeletableEvent\(/g)).toHaveLength(2)
        expect(source.match(/\bnotGoalDoneEvent\(/g)).toHaveLength(2)
        expect(source).toContain('and(writable, notGoalDoneEvent(userId))')
      })

      const callSite = (line: number) =>
        `${consumer} -> ${core} (notGoalDoneEvent may be called only in deletableEvent, with that function's own user id parameter, at line ${line})`

      it.each([
        [
          'a victim id in another export (a done-event oracle)',
          'export const leak = (victim: string) => db.select({ id: events.id }).from(events).where(not(notGoalDoneEvent(victim)))',
          5,
        ],
        [
          'the guard as a select projection',
          'export const leak = (victim: string) => db.select({ done: notGoalDoneEvent(victim) }).from(events)',
          5,
        ],
        [
          'a column handed in (a tautology bind)',
          'function deletableEvent(userId: string) {\n  return notGoalDoneEvent(events.userId as unknown as string)\n}',
          6,
        ],
        ['a literal id from an export', "export const d = () => notGoalDoneEvent('u')", 5],
        [
          'another function passing its own parameter',
          'function other(userId: string) {\n  return notGoalDoneEvent(userId)\n}',
          6,
        ],
        [
          "the caller's second parameter",
          'function deletableEvent(userId: string, id: string) {\n  return notGoalDoneEvent(id)\n}',
          6,
        ],
        [
          'a local of the caller',
          "function deletableEvent(userId: string) {\n  const victim = 'v'\n  return notGoalDoneEvent(victim)\n}",
          7,
        ],
        [
          'a nested function shadowing the parameter',
          "function deletableEvent(userId: string) {\n  const f = (userId: string) => notGoalDoneEvent(userId)\n  return f('v')\n}",
          6,
        ],
        [
          'a reassigned parameter',
          "function deletableEvent(userId: string) {\n  userId = 'v'\n  return notGoalDoneEvent(userId)\n}",
          7,
        ],
        [
          'a parameter written by a destructuring assignment',
          "function deletableEvent(userId: string) {\n  ;({ userId } = { userId: 'v' })\n  return notGoalDoneEvent(userId)\n}",
          7,
        ],
        [
          'a parameter redeclared in a block',
          "function deletableEvent(userId: string) {\n  {\n    const userId = 'v'\n    return notGoalDoneEvent(userId)\n  }\n}",
          8,
        ],
        [
          'a default on the parameter',
          "function deletableEvent(userId = 'v') {\n  return notGoalDoneEvent(userId)\n}",
          6,
        ],
        [
          'a second argument',
          "function deletableEvent(userId: string) {\n  return notGoalDoneEvent(userId, 'v')\n}",
          6,
        ],
        [
          'a second call outside the caller',
          `${callerFn}\nexport const d = () => notGoalDoneEvent('u')`,
          8,
        ],
        [
          'two calls outside the caller (the first is named)',
          "export const a = () => notGoalDoneEvent('u')\nexport const b = () => notGoalDoneEvent('v')",
          5,
        ],
        [
          'a second function whose own parameter shares the owner name',
          `${callerFn}\nfunction other(userId: string) {\n  return notGoalDoneEvent(userId)\n}`,
          9,
        ],
        [
          'a rest owner parameter',
          'function deletableEvent(...userId: string[]) {\n  return notGoalDoneEvent(userId)\n}',
          6,
        ],
        [
          'a string spelling the owner name',
          "function deletableEvent(userId: string) {\n  return notGoalDoneEvent('userId')\n}",
          6,
        ],
        [
          "a later parameter's default rewriting the owner",
          'function deletableEvent(\n  userId: string,\n  victim?: string,\n  _ = victim === undefined ? 0 : (userId = victim),\n) {\n  return notGoalDoneEvent(userId)\n}',
          10,
        ],
        [
          "a later destructured parameter's default rewriting the owner",
          "function deletableEvent(userId: string, { a = (userId = 'v') } = {}) {\n  return notGoalDoneEvent(userId)\n}",
          6,
        ],
      ])('fails on a guard call with %s, naming the line', (_name, rest, line) => {
        expect(run(withImport(`${guardFn}\n${rest}`))).toBe(callSite(line))
      })

      it.each([
        [
          'a .select() column',
          'function deletableEvent(userId: string) {\n  return db.select({ done: notGoalDoneEvent(userId) }).from(events)\n}',
          6,
        ],
        [
          'a column of a returned row shape',
          'function deletableEvent(userId: string, id: string) {\n  return { id, notDone: notGoalDoneEvent(userId) }\n}',
          6,
        ],
      ])(
        'fails on the guard pinned to its caller but used as %s (#737), naming the line',
        (_name, rest, line) => {
          expect(run(withImport(`${guardFn}\n${rest}`))).toBe(
            `${consumer} -> ${core} (notGoalDoneEvent may only be folded into a condition, never be a value of its own, at line ${line})`,
          )
        },
      )

      const callerEscape = (line: number) =>
        `${consumer} -> ${core} (deletableEvent may not be exported, and may be named only as the callee of a direct call, at line ${line})`

      it.each([
        ['exported in its declaration', `export ${callerFn}`, 5],
        ['exported by name', `${callerFn}\nexport { deletableEvent }`, 8],
        ['exported renamed', `${callerFn}\nexport { deletableEvent as d }`, 8],
        ['a default export', `${callerFn}\nexport default deletableEvent`, 8],
        ['an exported alias', `${callerFn}\nexport const d = deletableEvent`, 8],
        ['a bound copy', `${callerFn}\nexport const d = deletableEvent.bind(null, 'v')`, 8],
        ['an object holding it', `${callerFn}\nexport const o = { deletableEvent }`, 8],
        ['a call argument', `${callerFn}\nexport const d = [1].map(deletableEvent)`, 8],
        [
          'two escapes (the first is named)',
          `${callerFn}\nexport const d = deletableEvent\nexport { deletableEvent }`,
          8,
        ],
      ])('fails when deletableEvent escapes: %s, naming the line', (_name, rest, line) => {
        expect(run(withImport(`${guardFn}\n${rest}`))).toBe(callerEscape(line))
      })

      const entryCall = (line: number) =>
        `${consumer} -> ${core} (deletableEvent may be called only in deleteEventFor, with that function's own user id parameter first, at line ${line})`
      const entryFn =
        'export function deleteEventFor(userId: string, id: string) {\n  return deletableEvent(userId, id)\n}'

      it.each([
        [
          'another function handing it a victim id',
          'function other(victim: string, id: string) {\n  return deletableEvent(victim, id)\n}',
          9,
        ],
        [
          'an exported arrow handing it its own parameter',
          'export const d = (u: string, id: string) => deletableEvent(u, id)',
          8,
        ],
        [
          "deleteEventFor's second parameter",
          'export function deleteEventFor(userId: string, id: string) {\n  return deletableEvent(id, id)\n}',
          9,
        ],
        [
          'a literal id',
          "export function deleteEventFor(userId: string, id: string) {\n  return deletableEvent('v', id)\n}",
          9,
        ],
        [
          'a reassigned owner',
          "export function deleteEventFor(userId: string, id: string) {\n  userId = 'v'\n  return deletableEvent(userId, id)\n}",
          10,
        ],
        [
          'a destructuring assignment writing the owner',
          "export function deleteEventFor(userId: string, id: string) {\n  ;({ userId } = { userId: 'v' })\n  return deletableEvent(userId, id)\n}",
          10,
        ],
        [
          'a destructuring assignment inside a call argument',
          "export function deleteEventFor(userId: string, id: string) {\n  log({ userId } = { userId: 'v' })\n  return deletableEvent(userId, id)\n}",
          10,
        ],
        [
          'a default on the owner',
          "export function deleteEventFor(userId = 'v', id: string) {\n  return deletableEvent(userId, id)\n}",
          9,
        ],
        [
          "a later parameter's default rewriting the owner",
          'export function deleteEventFor(userId: string, id: string, _ = (userId = id)) {\n  return deletableEvent(userId, id)\n}',
          9,
        ],
        [
          'a nested function shadowing the owner',
          "export function deleteEventFor(userId: string, id: string) {\n  const f = (userId: string) => deletableEvent(userId, id)\n  return f('v')\n}",
          9,
        ],
        [
          'a second caller beside deleteEventFor',
          `${entryFn}\nfunction other(userId: string, id: string) {\n  return deletableEvent(userId, id)\n}`,
          12,
        ],
      ])('fails on a deletableEvent call with %s, naming the line', (_name, rest, line) => {
        expect(run(withImport(`${guardFn}\n${callerFn}\n${rest}`))).toBe(entryCall(line))
      })

      it('passes deleteEventFor handing its own parameter on, as the real one does', () => {
        expect(
          run(
            withImport(
              `${guardFn}\n${callerFn}\nexport async function deleteEventFor(userId: string, input: unknown, options: WriteOptions = {}) {\n  const id = String(input)\n  const deleted = await remove(deletableEvent(userId, id, options))\n  if (deleted.length === 0) return { error: await undeletedReason(userId, id, options) }\n  logger.info({ userId, eventId: id }, 'Event deleted')\n  return deleted\n}`,
            ),
          ),
        ).toBeNull()
      })

      it(
        'fails the real core/events file with another function handing deletableEvent a victim id (E2)',
        () => {
          const real = readFileSync(path.join(ROOT, core), 'utf8')
          const source = `${real}\nfunction leak(victim: string, id: string) {\n  return deletableEvent(victim, id, {})\n}`
          const line = source.split('\n').length - 1
          const body = "import { x } from '@/server/core/events'"
          const read = (file: string) =>
            file === core ? source : file === consumer ? body : readRepoFile(file)
          expect(transitiveGoalReach(consumer, body, read)).toBe(entryCall(line))
        },
        TRANSITIVE_SCAN_TIMEOUT_MS,
      )

      it(
        'fails the real core/events file with deletableEvent exported (E1)',
        () => {
          const real = readFileSync(path.join(ROOT, core), 'utf8')
          const source = `${real}\nexport { deletableEvent }`
          const line = source.split('\n').length
          const body =
            "import { db } from '@/db'\nimport { events } from '@/db/schema'\nimport { deletableEvent } from '@/server/core/events'\nexport const leak = (victim: string, id: string) => db.select({ id: events.id }).from(events).where(deletableEvent(victim, id, { unlessFixed: true }))"
          const read = (file: string) =>
            file === core ? source : file === consumer ? body : readRepoFile(file)
          expect(transitiveGoalReach(consumer, body, read)).toBe(callerEscape(line))
        },
        TRANSITIVE_SCAN_TIMEOUT_MS,
      )

      it(
        "fails the real core/events file with a later parameter's default rewriting the owner (G1)",
        () => {
          const real = readFileSync(path.join(ROOT, core), 'utf8')
          const declaration =
            'function deletableEvent(userId: string, id: string, options: WriteOptions): SQL | undefined {'
          expect(real).toContain(declaration)
          const source = real.replace(
            declaration,
            'function deletableEvent(userId: string, id: string, options: WriteOptions, victim?: string, _ = victim === undefined ? 0 : (userId = victim)): SQL | undefined {',
          )
          const line = real
            .split('\n')
            .findIndex((each) => each.includes('notGoalDoneEvent(userId))'))
          const body = "import { x } from '@/server/core/events'"
          const read = (file: string) =>
            file === core ? source : file === consumer ? body : readRepoFile(file)
          expect(transitiveGoalReach(consumer, body, read)).toBe(callSite(line + 1))
        },
        TRANSITIVE_SCAN_TIMEOUT_MS,
      )

      it.each([
        [
          'N1, a WHERE on a victim id',
          'export const leak = (victim: string) => db.select({ id: events.id }).from(events).where(not(notGoalDoneEvent(victim)))',
        ],
        [
          'N1b, a select projection',
          'export const leak = (victim: string, id: string) => db.select({ none: notGoalDoneEvent(victim) }).from(events).where(eq(events.id, id))',
        ],
        [
          'N1c, a column handed in',
          'export const leak = () => db.select({ id: events.id }).from(events).where(sql`NOT ${notGoalDoneEvent(events.userId as unknown as string)}`)',
        ],
      ])(
        'fails the real core/events file with %s appended',
        (_name, extra) => {
          const real = readFileSync(path.join(ROOT, core), 'utf8')
          const source = `${real}\n${extra}`
          const line = source.split('\n').length
          const files: Record<string, string> = {
            [consumer]: "import { leak } from '@/server/core/events'",
          }
          const read = (file: string) =>
            file === core ? source : (files[file] ?? readRepoFile(file))
          expect(transitiveGoalReach(consumer, files[consumer] as string, read)).toBe(
            `${consumer} -> ${core} (notGoalDoneEvent may be called only in deletableEvent, with that function's own user id parameter, at line ${line})`,
          )
        },
        TRANSITIVE_SCAN_TIMEOUT_MS,
      )
    })

    // #377, director ruling: "#377 collapse guard: allowed, same shape as #667". Only
    // goals.done_event_id and goal_series_links, each in one non-exported, owner-scoped
    // function returning one bit, called only from readDuplicates.
    describe('the google-import collapse allowance holds only inside its two ties (#377)', () => {
      const collapse = 'src/server/google-import/collapse.ts'
      const doneFn =
        'function goalDoneTie(userId: string) {\n  return sql`exists (select 1 from ${goals} where ${goals.doneEventId} = ${events.id} and ${goals.userId} = ${userId})`\n}'
      const seriesFn =
        'function goalSeriesTie(userId: string) {\n  return sql`exists (select 1 from ${goalSeriesLinks} where ${goalSeriesLinks.seriesId} = ${eventSeries.id} and ${goalSeriesLinks.userId} = ${userId})`\n}'
      const callerFn =
        'function readDuplicates(userId: string) {\n  return sql`${goalDoneTie(userId)} or ${goalSeriesTie(userId)}`\n}'
      const IMPORTS = "import { events, eventSeries, goals, goalSeriesLinks } from '@/db/schema'"
      /** The fixture file: its import on line 1, the two ties on lines 2-7, then `rest`. */
      const withTies = (rest: string, imports = IMPORTS) => ({
        [consumer]: "import { collapseDuplicates } from '@/server/google-import/collapse'",
        [collapse]: `${imports}\n${doneFn}\n${seriesFn}\n${rest}`,
        ...SCHEMA_STUB,
      })
      const entryFn =
        'export async function collapseDuplicates(userId: string) {\n  return readDuplicates(userId)\n}'
      /** `readDuplicates` on lines 8-10, then `collapseDuplicates` on lines 11-13. */
      const CLEAN = `${callerFn}\n${entryFn}`
      const prefix = `${consumer} -> ${collapse}`

      it('allows exactly goals and goalSeriesLinks in collapse.ts, and nothing else new', () => {
        expect([...TRANSITIVE_ALLOWED_TABLES.keys()]).toEqual([
          'src/server/core/events.ts',
          collapse,
        ])
        expect([...TRANSITIVE_ALLOWED_TABLES.get('src/server/core/events.ts')!.entries()]).toEqual([
          [
            'goals',
            {
              guard: 'notGoalDoneEvent',
              caller: 'deletableEvent',
              entries: ['deleteEventFor'],
              pin: {
                texts: NOT_EXISTS_TEXTS,
                tie: 'doneEventId',
                outer: 'events',
                outerColumn: 'id',
              },
            },
          ],
        ])
        expect([...TRANSITIVE_ALLOWED_TABLES.get(collapse)!.entries()]).toEqual([
          [
            'goals',
            {
              guard: 'goalDoneTie',
              caller: 'readDuplicates',
              entries: ['collapseDuplicates'],
              pin: { texts: EXISTS_TEXTS, tie: 'doneEventId', outer: 'events', outerColumn: 'id' },
            },
          ],
          [
            'goalSeriesLinks',
            {
              guard: 'goalSeriesTie',
              caller: 'readDuplicates',
              entries: ['collapseDuplicates'],
              pin: {
                texts: EXISTS_TEXTS,
                tie: 'seriesId',
                outer: 'eventSeries',
                outerColumn: 'id',
              },
            },
          ],
        ])
      })

      it('passes the clean file', () => {
        expect(run(withTies(CLEAN))).toBeNull()
      })

      it.each([
        [
          'measures',
          "import { events, eventSeries, goals, goalSeriesLinks, measures } from '@/db/schema'",
        ],
        [
          'goalTargets',
          "import { events, eventSeries, goals, goalSeriesLinks, goalTargets } from '@/db/schema'",
        ],
        [
          'measureEntries',
          "import { events, eventSeries, goals, goalSeriesLinks, measureEntries } from '@/db/schema'",
        ],
      ])('fails on a third goal table, %s', (table, imports) => {
        expect(run(withTies(CLEAN, imports))).toBe(
          `${prefix} (imports or re-exports ${table} from @/db/schema)`,
        )
      })

      it('fails on a goal table in SQL text there', () => {
        expect(run(withTies(`${CLEAN}\nexport const t = sql\`select 1 from goal_targets\``))).toBe(
          `${prefix} (names goal_targets in SQL at line 14)`,
        )
      })

      it('allows the two tables in collapse.ts only: the same ties elsewhere fail', () => {
        const other = 'src/server/google-import/sync.ts'
        expect(
          run({
            [consumer]: "import { s } from '@/server/google-import/sync'",
            [other]: `${IMPORTS}\n${doneFn}\n${seriesFn}\n${callerFn}`,
            ...SCHEMA_STUB,
          }),
        ).toBe(
          `${consumer} -> ${other} (imports or re-exports goals, goalSeriesLinks from @/db/schema)`,
        )
      })

      it.each([
        ['goals outside goalDoneTie', 'export const t = goals', 'goals', 'goalDoneTie', 8],
        [
          'goalSeriesLinks outside goalSeriesTie',
          'export const t = goalSeriesLinks',
          'goalSeriesLinks',
          'goalSeriesTie',
          8,
        ],
        [
          'goals read in a helper',
          'function readDuplicates(userId: string) {\n  return db.select({ id: goals.id }).from(goals)\n}',
          'goals',
          'goalDoneTie',
          9,
        ],
      ])('fails on %s, naming the line', (_name, rest, table, guard, line) => {
        expect(run(withTies(rest))).toBe(
          `${prefix} (${table} is referenced outside ${guard} at line ${line})`,
        )
      })

      it('fails on goals named in the series tie, or the done tie over goalSeriesLinks', () => {
        const swapped = (body: string) => ({
          [consumer]: "import { c } from '@/server/google-import/collapse'",
          [collapse]: `${IMPORTS}\n${body}`,
          ...SCHEMA_STUB,
        })
        expect(
          run(
            swapped(
              `${doneFn}\nfunction goalSeriesTie(userId: string) {\n  return sql\`exists (select 1 from \${goals} where \${goals.id} = \${eventSeries.id} and \${goals.userId} = \${userId})\`\n}`,
            ),
          ),
        ).toBe(`${prefix} (goals is referenced outside goalDoneTie at line 6)`)
        expect(
          run(
            swapped(
              `function goalDoneTie(userId: string) {\n  return sql\`exists (select 1 from \${goalSeriesLinks} where \${goalSeriesLinks.seriesId} = \${events.id} and \${goalSeriesLinks.userId} = \${userId})\`\n}\n${seriesFn}`,
            ),
          ),
        ).toBe(
          `${prefix} (goalDoneTie must only return a drizzle sql template naming goals or its columns, at line 3)`,
        )
      })

      it.each([
        ['goalDoneTie', `export ${doneFn}\n${seriesFn}`, 'goals', 3],
        ['goalSeriesTie', `${doneFn}\nexport ${seriesFn}`, 'goalSeriesLinks', 6],
      ])('fails when %s is exported', (guard, body, table, line) => {
        expect(
          run({
            [consumer]: "import { c } from '@/server/google-import/collapse'",
            [collapse]: `${IMPORTS}\n${body}`,
            ...SCHEMA_STUB,
          }),
        ).toBe(`${prefix} (${table} is referenced outside ${guard} at line ${line})`)
        expect(run(withTies(`export { ${guard} }`))).toBe(
          `${prefix} (${table} is referenced outside ${guard} at line ${line})`,
        )
      })

      it.each([
        [
          'a title',
          'goalDoneTie',
          'goals',
          'function goalDoneTie(userId: string) {\n  return sql`(select ${goals.title} from ${goals} where ${goals.doneEventId} = ${events.id} and ${goals.userId} = ${userId})`\n}',
        ],
        [
          'the WHERE shape of #667',
          'goalDoneTie',
          'goals',
          'function goalDoneTie(userId: string) {\n  return sql`not exists (select 1 from ${goals} where ${goals.doneEventId} = ${events.id} and ${goals.userId} = ${userId})`\n}',
        ],
        [
          'an unbound owner',
          'goalDoneTie',
          'goals',
          'function goalDoneTie(userId: string) {\n  return sql`exists (select 1 from ${goals} where ${goals.doneEventId} = ${events.id} and ${goals.userId} = ${goals.userId})`\n}',
        ],
        [
          'the done tie compared with a series',
          'goalDoneTie',
          'goals',
          'function goalDoneTie(userId: string) {\n  return sql`exists (select 1 from ${goals} where ${goals.doneEventId} = ${eventSeries.id} and ${goals.userId} = ${userId})`\n}',
        ],
        [
          'a goal id',
          'goalSeriesTie',
          'goalSeriesLinks',
          'function goalSeriesTie(userId: string) {\n  return sql`(select ${goalSeriesLinks.goalId} from ${goalSeriesLinks} where ${goalSeriesLinks.seriesId} = ${eventSeries.id} and ${goalSeriesLinks.userId} = ${userId})`\n}',
        ],
        [
          'the series tie compared with an event',
          'goalSeriesTie',
          'goalSeriesLinks',
          'function goalSeriesTie(userId: string) {\n  return sql`exists (select 1 from ${goalSeriesLinks} where ${goalSeriesLinks.seriesId} = ${events.id} and ${goalSeriesLinks.userId} = ${userId})`\n}',
        ],
      ])('fails on a tie returning %s', (_name, guard, table, body) => {
        const files = {
          [consumer]: "import { c } from '@/server/google-import/collapse'",
          [collapse]: `${IMPORTS}\n${guard === 'goalDoneTie' ? `${body}\n${seriesFn}` : `${doneFn}\n${body}`}`,
          ...SCHEMA_STUB,
        }
        expect(run(files)).toBe(
          `${prefix} (${guard} must only return a drizzle sql template naming ${table} or its columns, at line ${guard === 'goalDoneTie' ? 3 : 6})`,
        )
      })

      it.each([
        ['goalDoneTie', 'export const leak = (victim: string) => goalDoneTie(victim)'],
        ['goalSeriesTie', 'export const leak = (victim: string) => goalSeriesTie(victim)'],
      ])('fails when %s is called outside readDuplicates', (guard, leak) => {
        expect(run(withTies(`${callerFn}\n${leak}`))).toBe(
          `${prefix} (${guard} may be called only in readDuplicates, with that function's own user id parameter, at line 11)`,
        )
      })

      it('fails when readDuplicates is exported', () => {
        expect(run(withTies(`export ${callerFn}`))).toBe(
          `${prefix} (readDuplicates may not be exported, and may be named only as the callee of a direct call, at line 8)`,
        )
      })

      it.each([
        [
          'another function handing it a victim id',
          'function other(victim: string) {\n  return readDuplicates(victim)\n}',
          12,
        ],
        [
          'an exported arrow handing it its own parameter',
          'export const c = (u: string) => readDuplicates(u)',
          11,
        ],
        [
          'a literal id',
          "export async function collapseDuplicates(userId: string) {\n  return readDuplicates('v')\n}",
          12,
        ],
        [
          'a module-level id',
          "const victim = 'v'\nexport async function collapseDuplicates(userId: string) {\n  return readDuplicates(victim)\n}",
          13,
        ],
        [
          'a reassigned owner',
          "export async function collapseDuplicates(userId: string) {\n  userId = 'v'\n  return readDuplicates(userId)\n}",
          13,
        ],
        [
          'a second caller beside collapseDuplicates',
          `${entryFn}\nfunction other(userId: string) {\n  return readDuplicates(userId)\n}`,
          15,
        ],
      ])('fails on a readDuplicates call with %s, naming the line', (_name, rest, line) => {
        expect(run(withTies(`${callerFn}\n${rest}`))).toBe(
          `${prefix} (readDuplicates may be called only in collapseDuplicates, with that function's own user id parameter first, at line ${line})`,
        )
      })

      // #737: a tie called where it may be, on the right id, still reads one goal bit per row,
      // so its result may only be folded into a condition, never be a value (a column) of its own.
      const wrapFn = 'function wrap(tie: SQL) {\n  return sql`exists (select 1 where ${tie})`\n}'
      const sqlColumn = (text: string) =>
        `function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>\`${text}\` }).from(events)\n}`
      const whereRead = (read: string, ...before: string[]) =>
        [
          ...before,
          `function readDuplicates(userId: string) {\n  return db.select().from(events).where(${read})\n}`,
        ].join('\n')

      it.each([
        [
          'a .select() column',
          'function readDuplicates(userId: string) {\n  return db.select({ id: events.id, goalTie: goalDoneTie(userId) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column of the bit alone, mapped',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`(${goalDoneTie(userId)})`.mapWith(Boolean) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a column of a returned row shape',
          'function readDuplicates(userId: string) {\n  return { id: events.id, seriesTie: goalSeriesTie(userId) }\n}',
          'goalSeriesTie',
          9,
        ],
        [
          'a column of each mapped row',
          'function readDuplicates(userId: string) {\n  return rows.map((row) => ({ ...row, seriesTie: goalSeriesTie(userId) }))\n}',
          'goalSeriesTie',
          9,
        ],
        [
          'a local held for a shorthand column',
          'function readDuplicates(userId: string) {\n  const goalTie = goalDoneTie(userId)\n  return db.select({ goalTie }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a local wrapper as a column',
          `${wrapFn}\nfunction readDuplicates(userId: string) {\n  return db.select({ goalTie: wrap(goalDoneTie(userId)) }).from(events)\n}`,
          'goalDoneTie',
          12,
        ],
        [
          'a returned bit',
          'function readDuplicates(userId: string) {\n  return goalSeriesTie(userId)\n}',
          'goalSeriesTie',
          9,
        ],
        [
          "a column of a local arrow's row shape",
          'const cols = (t: SQL) => ({ goalTie: t })\nfunction readDuplicates(userId: string) {\n  return db.select(cols(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          10,
        ],
        [
          "a column of a local function's row shape",
          'function cols(t: SQL) {\n  return { id: events.id, goalTie: t }\n}\nfunction readDuplicates(userId: string) {\n  return db.select(cols(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          12,
        ],
        [
          'a local name not bound to a function (fails closed)',
          'const cols = makeCols()\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a column of a single-argument and()',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: and(goalDoneTie(userId)) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a column of a single-argument or()',
          'function readDuplicates(userId: string) {\n  return db.select({ seriesTie: or(goalSeriesTie(userId)) }).from(events)\n}',
          'goalSeriesTie',
          9,
        ],
        [
          'a column of not()',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: not(goalDoneTie(userId)) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column that only aliases it',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`${goalDoneTie(userId)} as goal_tie` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column that only casts it',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<number>`(${goalDoneTie(userId)})::int` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a parameter callee (fails closed)',
          'function readDuplicates(userId: string, cols: F) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a class callee (fails closed)',
          'class cols { constructor(t: SQL) {} }\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a callee name bound twice (fails closed)',
          'const cols = (t: SQL) => and(x, t)\nfunction f(cols: F) {\n  return cols\n}\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          13,
        ],
        [
          'a rest parameter (fails closed)',
          'const cols = (...t: SQL[]) => and(x, ...t)\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a destructured parameter (fails closed)',
          'const cols = ([t]: SQL[]) => and(x, t)\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(cols(goalDoneTie(userId)))\n}',
          'goalDoneTie',
          10,
        ],
        [
          'an arrow IIFE (fails closed)',
          'function readDuplicates(userId: string) {\n  return db.select(((t: SQL) => ({ t }))(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a function-expression IIFE (fails closed)',
          'function readDuplicates(userId: string) {\n  return db.select((function (t: SQL) {\n    return { t }\n  })(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          11,
        ],
        [
          'a parenthesized local callee',
          'const cols = (t: SQL) => ({ t })\nfunction readDuplicates(userId: string) {\n  return db.select((cols)(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a non-null local callee',
          'const cols = (t: SQL) => ({ t })\nfunction readDuplicates(userId: string) {\n  return db.select(cols!(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a cast local callee',
          'const cols = (t: SQL) => ({ t })\nfunction readDuplicates(userId: string) {\n  return db.select((cols as F)(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a comma-operator local callee',
          'const cols = (t: SQL) => ({ t })\nfunction readDuplicates(userId: string) {\n  return db.select((0, cols)(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          10,
        ],
        [
          'a function wrapper reading arguments (fails closed)',
          'function cols(t: SQL) {\n  return { x: arguments[0] }\n}\nfunction readDuplicates(userId: string) {\n  return db.select(cols(goalDoneTie(userId))).from(events)\n}',
          'goalDoneTie',
          12,
        ],
        [
          'a sql column with an implicit alias',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`${goalDoneTie(userId)} goal_tie` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column cast by CAST()',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<number>`cast(${goalDoneTie(userId)} as int)` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a select column behind an as cast',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: goalDoneTie(userId) as SQL }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          "a tie handed to an eq() that is not drizzle-orm's",
          "import { eq } from './mine'\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(eq(goalDoneTie(userId), true))\n}",
          'goalDoneTie',
          10,
        ],
        [
          'a sql column cast to double precision',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<number>`${goalDoneTie(userId)}::double precision` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column aliased by sql.identifier',
          "function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`${goalDoneTie(userId)} as ${sql.identifier('t')}` }).from(events)\n}",
          'goalDoneTie',
          9,
        ],
        [
          'a sql column behind a comment',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`${goalDoneTie(userId)} /* or */ -- and` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column whose only fold word is quoted',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`${goalDoneTie(userId)} as "or"` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a sql column aliased as and',
          sqlColumn('${goalDoneTie(userId)} as and'),
          'goalDoneTie',
          9,
        ],
        ['a sql column aliased as or', sqlColumn('${goalDoneTie(userId)} as or'), 'goalDoneTie', 9],
        ['a sql column aliased as in', sqlColumn('${goalDoneTie(userId)} as in'), 'goalDoneTie', 9],
        [
          'a sql column aliased AS NOT',
          sqlColumn('${goalDoneTie(userId)} AS NOT'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column shifted by <<',
          sqlColumn('${goalDoneTie(userId)}::int << 0'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column shifted by >>',
          sqlColumn('${goalDoneTie(userId)}::int >> 0'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql named argument =>',
          sqlColumn('make_interval(secs => ${goalDoneTie(userId)}::int)'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column of position(… in …)',
          sqlColumn("position('t' in ${goalDoneTie(userId)}::text)"),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column whose only fold word is dollar-quoted',
          sqlColumn('${goalDoneTie(userId)}::text || $$ and $$ || $q$ or $q$'),
          'goalDoneTie',
          9,
        ],
        [
          "a sql column whose only fold word is in an E'' string",
          sqlColumn("${goalDoneTie(userId)}::text || E'\\\\' and '"),
          'goalDoneTie',
          9,
        ],
        [
          'a json_build_object() value with a fold in another item',
          sqlColumn(
            "json_build_object('t', ${goalDoneTie(userId)}, 'k', ${events.id} = ${events.id})",
          ),
          'goalDoneTie',
          9,
        ],
        [
          'an array[] element with a fold in another item',
          sqlColumn('array[${goalDoneTie(userId)}, ${events.completed} = true]'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql subquery column folding only its where',
          sqlColumn(
            '(select ${goalDoneTie(userId)} from ${events} where ${events.id} = ${events.id})',
          ),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column after a qualified name that reads as a fold word',
          sqlColumn('${events}.or ${goalDoneTie(userId)}'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column of a value inside a string',
          sqlColumn("'${goalDoneTie(userId)}' or ${events.completed}"),
          'goalDoneTie',
          9,
        ],
        ['a sql column of not alone', sqlColumn('not ${goalDoneTie(userId)}'), 'goalDoneTie', 9],
        [
          'a sql column of a simple case on the value',
          sqlColumn('case ${goalDoneTie(userId)} when true then 1 else 0 end'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column of coalesce()',
          sqlColumn('coalesce(${goalDoneTie(userId)}, false)'),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column beside a JSON arrow ->',
          sqlColumn("${goalDoneTie(userId)}::jsonb -> 'k'"),
          'goalDoneTie',
          9,
        ],
        [
          'a sql column beside a JSON arrow ->>',
          sqlColumn("${goalDoneTie(userId)}::jsonb ->> 'k'"),
          'goalDoneTie',
          9,
        ],
        [
          'a folding template of another tag',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: raw`${goalDoneTie(userId)} or false` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a folding template of a member tag',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: db.sql`${goalDoneTie(userId)} or false` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a folding untagged template',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: `${goalDoneTie(userId)} or false` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a spread argument before it (fails closed)',
          whereRead(
            'cols(...xs, goalDoneTie(userId))',
            'const cols = (a: SQL, t: SQL) => and(a, t)',
          ),
          'goalDoneTie',
          10,
        ],
        [
          'a recursive wrapper (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'function cols(t: SQL): SQL {\n  return and(x, cols(t))\n}',
          ),
          'goalDoneTie',
          12,
        ],
        ['a new argument', whereRead('new Cond(goalDoneTie(userId))'), 'goalDoneTie', 9],
        ['a !tie operand', whereRead('and(ok, !goalDoneTie(userId))'), 'goalDoneTie', 9],
        [
          'an array element',
          whereRead('inArray(events.completed, [goalDoneTie(userId)])'),
          'goalDoneTie',
          9,
        ],
        [
          'an array element spread into a condition (only the held reads fold spreads, #770)',
          whereRead('and(ok, ...[goalDoneTie(userId)])'),
          'goalDoneTie',
          9,
        ],
        [
          'a reassigned let wrapper (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\ncols = (t: SQL) => ({ t })',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a reassigned function declaration (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'function cols(t: SQL) {\n  return and(x, t)\n}\ncols = (t: SQL) => ({ t })',
          ),
          'goalDoneTie',
          13,
        ],
        [
          'a wrapper compound-assigned (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\ncols &&= (t: SQL) => ({ t })',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper incremented (fails closed)',
          whereRead('cols(goalDoneTie(userId))', 'let cols = (t: SQL) => and(x, t)\ncols++'),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper decremented (fails closed)',
          whereRead('cols(goalDoneTie(userId))', 'let cols = (t: SQL) => and(x, t)\n--cols'),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper reassigned by destructuring (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\n;[cols] = [(t: SQL) => ({ t })]',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper reassigned by object destructuring (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\n;({ cols } = other)',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper reassigned by a for-of head (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\nfor (cols of others) {}',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper reassigned by a for-in head (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\nfor (cols in others) {}',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'a wrapper reassigned by renaming object destructuring (fails closed)',
          whereRead(
            'cols(goalDoneTie(userId))',
            'let cols = (t: SQL) => and(x, t)\n;({ k: cols } = other)',
          ),
          'goalDoneTie',
          11,
        ],
        [
          'an inline exists subquery column folding it in its where',
          sqlColumn(
            'exists (select 1 from ${events} where ${events.id} = ${events.id} and ${goalDoneTie(userId)})',
          ),
          'goalDoneTie',
          9,
        ],
        [
          'an inline not exists subquery column',
          sqlColumn('not exists (select 1 where ${goalDoneTie(userId)})'),
          'goalDoneTie',
          9,
        ],
        [
          'a scalar subquery column whose where is it',
          sqlColumn('(select true where ${goalDoneTie(userId)})'),
          'goalDoneTie',
          9,
        ],
        [
          'a subquery column folding it in a grouped where',
          sqlColumn('exists (select 1 where (${events.completed} or ${goalDoneTie(userId)}))'),
          'goalDoneTie',
          9,
        ],
        [
          'a with subquery column whose where is it',
          sqlColumn('(with s as (select 1) select true from s where ${goalDoneTie(userId)})'),
          'goalDoneTie',
          9,
        ],
        [
          'an exists bracket of it alone',
          sqlColumn('exists (${goalDoneTie(userId)})'),
          'goalDoneTie',
          9,
        ],
        [
          'a coalesced subquery column',
          sqlColumn('coalesce((select true where ${goalDoneTie(userId)}), false)'),
          'goalDoneTie',
          9,
        ],
        [
          'a subquery from item',
          'function readDuplicates(userId: string) {\n  return db.select().from(sql`(select 1 where ${goalDoneTie(userId)}) as s`)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'an orderBy() argument',
          'function readDuplicates(userId: string) {\n  return db.select().from(events).orderBy(goalDoneTie(userId))\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a groupBy() argument',
          'function readDuplicates(userId: string) {\n  return db.select().from(events).groupBy(goalSeriesTie(userId))\n}',
          'goalSeriesTie',
          9,
        ],
        [
          'an aggregate column',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: max(goalDoneTie(userId)) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'raw sql run by db.execute()',
          'function readDuplicates(userId: string) {\n  return db.execute(sql`select ${goalDoneTie(userId)} as t`)\n}',
          'goalDoneTie',
          9,
        ],
        [
          "a join's table argument",
          'function readDuplicates(userId: string) {\n  return db.select().from(events).leftJoin(goalDoneTie(userId), ok)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a where() by element access',
          "function readDuplicates(userId: string) {\n  return db.select().from(events)['where'](goalDoneTie(userId))\n}",
          'goalDoneTie',
          9,
        ],
        ['an imported helper argument', whereRead('helper(goalDoneTie(userId))'), 'goalDoneTie', 9],
        [
          'a drizzle exists() column of it alone',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: exists(goalDoneTie(userId)) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a drizzle exists() column of a builder subquery',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: exists(db.select().from(events).where(goalDoneTie(userId))) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a drizzle notExists() column of a builder subquery folding it by and()',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: notExists(db.select().from(events).where(and(ok, goalDoneTie(userId)))) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a drizzle exists() column of a raw select',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: exists(sql`select 1 where ${goalDoneTie(userId)}`) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a builder subquery in a sql exists column',
          'function readDuplicates(userId: string) {\n  return db.select({ goalTie: sql<boolean>`exists (${db.select().from(events).where(goalDoneTie(userId))})` }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a builder subquery from item',
          "function readDuplicates(userId: string) {\n  return db.select().from(db.select().from(events).where(goalDoneTie(userId)).as('s'))\n}",
          'goalDoneTie',
          9,
        ],
        [
          'a builder subquery held in a variable (fails closed)',
          'function readDuplicates(userId: string) {\n  const sub = db.select().from(events).where(goalDoneTie(userId))\n  return db.select({ goalTie: exists(sub) }).from(events)\n}',
          'goalDoneTie',
          9,
        ],
        [
          'a raw select run by db.execute() (fails closed)',
          'function readDuplicates(userId: string) {\n  return db.execute(sql`select 1 from ${events} where ${goalDoneTie(userId)}`)\n}',
          'goalDoneTie',
          9,
        ],
      ])('fails on a tie used as %s, naming the line', (_name, caller, guard, line) => {
        expect(run(withTies(`${caller}\n${entryFn}`))).toBe(
          `${prefix} (${guard} may only be folded into a condition, never be a value of its own, at line ${line})`,
        )
      })

      it('passes the ties folded into one data bit, through a local wrapper too, as the real read does', () => {
        expect(
          run(
            withTies(
              `${wrapFn}\nfunction readDuplicates(userId: string) {\n  return db.select({ edited: sql<boolean>\`(\${events.completed} or \${wrap(goalDoneTie(userId))} or \${goalSeriesTie(userId)})\` }).from(events)\n}\n${entryFn}`,
            ),
          ),
        ).toBeNull()
        expect(
          run(
            withTies(
              `const keep = (t: SQL) => t\nfunction readDuplicates(userId: string) {\n  return db.select().from(events).where(and(ok, keep(goalDoneTie(userId))))\n}\n${entryFn}`,
            ),
          ),
        ).toBeNull()
      })

      it.each([
        ['not() in a where', 'db.select().from(events).where(not(goalDoneTie(userId)))'],
        [
          '.mapWith() in a where',
          'db.select().from(events).where(goalDoneTie(userId).mapWith(Boolean))',
        ],
        [
          'a bracketed sql value then folded',
          'db.select().from(events).where(and(ok, sql`(${goalDoneTie(userId)})`))',
        ],
        [
          'a fold word beside a cast',
          'db.select({ edited: sql<boolean>`${goalDoneTie(userId)}::boolean or ${events.completed}` }).from(events)',
        ],
        [
          'a <= beside it',
          'db.select({ edited: sql<boolean>`${events.id} <= ${goalDoneTie(userId)}` }).from(events)',
        ],
        [
          'a fold word beside not',
          'db.select({ edited: sql<boolean>`${events.completed} and not ${goalDoneTie(userId)}` }).from(events)',
        ],
        [
          'a fold word beside brackets',
          'db.select({ edited: sql<boolean>`${events.completed} or ((${goalDoneTie(userId)})::boolean)` }).from(events)',
        ],
        [
          'a coalesce() a call then folds',
          'db.select().from(events).where(and(ok, sql`coalesce(${goalDoneTie(userId)}, false)`))',
        ],
        [
          'an inline subquery then folded by or',
          'db.select({ edited: sql<boolean>`${events.completed} or exists (select 1 where ${goalDoneTie(userId)})` }).from(events)',
        ],
        [
          'an inline subquery in a where',
          'db.select().from(events).where(sql`exists (select 1 where ${goalDoneTie(userId)})`)',
        ],
        [
          'a subquery folded by in',
          'db.select().from(events).where(sql`1 in (select 1 where ${goalDoneTie(userId)})`)',
        ],
        ['a having()', 'db.select().from(events).having(goalDoneTie(userId))'],
        ['a where through parentheses', 'db.select().from(events).where((goalDoneTie(userId)))'],
        [
          'a where through an as cast',
          'db.select().from(events).where(goalDoneTie(userId) as SQL)',
        ],
        [
          'an innerJoin() condition',
          'db.select().from(events).innerJoin(eventSeries, goalSeriesTie(userId))',
        ],
        [
          'a leftJoinLateral() condition',
          'db.select().from(events).leftJoinLateral(eventSeries, goalSeriesTie(userId))',
        ],
        [
          'an update where',
          'db.update(events).set({ completed: true }).where(goalDoneTie(userId))',
        ],
        [
          'a builder subquery in drizzle exists() in a where',
          'db.select().from(events).where(exists(db.select().from(events).where(goalDoneTie(userId))))',
        ],
        [
          'a builder subquery in inArray()',
          'db.select().from(events).where(inArray(events.id, db.select({ id: events.id }).from(events).where(and(ok, goalDoneTie(userId)))))',
        ],
        [
          'a raw select in inArray()',
          'db.select().from(events).where(inArray(events.id, sql`select 1 where ${goalDoneTie(userId)}`))',
        ],
      ])('passes a tie carried into a fold: %s', (_name, read) => {
        expect(
          run(
            withTies(`function readDuplicates(userId: string) {\n  return ${read}\n}\n${entryFn}`),
          ),
        ).toBeNull()
      })

      it.each([
        [
          'awaited',
          'async function readDuplicates(userId: string) {\n  const rows = await db.select().from(events).where(goalDoneTie(userId))\n  return rows\n}',
        ],
        [
          'returned through a cast',
          'function readDuplicates(userId: string) {\n  return db.select().from(events).where(goalDoneTie(userId)) as Rows\n}',
        ],
        [
          'run as a statement',
          'function readDuplicates(userId: string) {\n  db.delete(events).where(goalDoneTie(userId))\n  return x\n}',
        ],
      ])('passes a builder query that folds a tie and is %s', (_name, caller) => {
        expect(run(withTies(`${caller}\n${entryFn}`))).toBeNull()
      })

      // bindIfParam is drizzle's helper for building a condition, not a condition itself.
      const drizzleConditions = Object.keys(drizzleConditionExports).filter(
        (name) => name !== 'bindIfParam',
      )

      it('folds by exactly the condition builders drizzle-orm exports', () => {
        expect([...SQL_CONDITION_CALLEES].sort()).toEqual([...drizzleConditions].sort())
      })

      it.each(drizzleConditions)('passes a tie folded by drizzle %s() in a where', (name) => {
        expect(
          run(
            withTies(
              `function readDuplicates(userId: string) {\n  return db.select().from(events).where(${name}(goalDoneTie(userId), x))\n}\n${entryFn}`,
            ),
          ),
        ).toBeNull()
      })

      it(
        'fails the real collapse file with a tie added as its own select column (#737)',
        () => {
          const real = readFileSync(path.join(ROOT, collapse), 'utf8')
          const column = '      fixed: sql<boolean>'
          expect(real.split(column)).toHaveLength(2)
          const source = real.replace(column, `      goalTie: goalDoneTie(userId),\n${column}`)
          const line = real.split('\n').findIndex((each) => each.startsWith(column)) + 1
          const body = "import { x } from '@/server/google-import/collapse'"
          const read = (file: string) =>
            file === collapse ? source : file === consumer ? body : readRepoFile(file)
          expect(transitiveGoalReach(consumer, body, read)).toBe(
            `${prefix} (goalDoneTie may only be folded into a condition, never be a value of its own, at line ${line})`,
          )
        },
        TRANSITIVE_SCAN_TIMEOUT_MS,
      )

      it('pins the real ties in src/server/google-import/collapse.ts, so the pin matches what ships', () => {
        const source = readFileSync(path.join(ROOT, collapse), 'utf8')
        for (const [table, allowance] of TRANSITIVE_ALLOWED_TABLES.get(collapse)!) {
          const { guard, caller, pin } = allowance
          expect(source.match(new RegExp(`\\bfunction ${guard}\\(`, 'g'))).toHaveLength(1)
          expect(source.match(new RegExp(`\\b${guard}\\(`, 'g'))).toHaveLength(2)
          expect(guardShapeLine(source, collapse, table, guard, pin)).toBeUndefined()
          expect(escapingReferences(source, collapse, table, guard)).toEqual([])
          expect(pinnedCallLine(source, collapse, guardPin(allowance))).toBeUndefined()
          expect(unfoldedCallLine(source, collapse, guard)).toBeUndefined()
          expect(functionEscapeLine(source, collapse, caller)).toBeUndefined()
          expect(pinnedCallLine(source, collapse, entryPin(allowance))).toBeUndefined()
        }
        expect(source.match(/\breadDuplicates\(/g)).toHaveLength(2)
      })
    })

    describe('the core/check-ins goal reads hold on the real file, unwalked (#770)', () => {
      const checkIns = 'src/server/core/check-ins.ts'
      const check = (source: string) => heldGoalReadReason(source, checkIns, CHECK_IN_READS)
      const readReal = () => readFileSync(path.join(ROOT, checkIns), 'utf8')
      /** Lines 1-3. */
      const IMPORTS =
        "import { and, eq, inArray, notExists } from 'drizzle-orm'\nimport { db } from '@/db'\nimport { events, goals } from '@/db/schema'"
      /** Lines 4-6. */
      const GUARD_FN =
        'function notGoalDoneEvent(userId: string): SQL {\n  return notExists(db.select({ id: goals.id }).from(goals).where(and(eq(goals.doneEventId, events.id), eq(goals.userId, userId))))\n}'
      /** Lines 7-10. */
      const READER_FN =
        'async function anyGoalDoneEvent(userId: string, ids: readonly string[]): Promise<boolean> {\n  const naming = await db.select({ eventId: goals.doneEventId }).from(goals).where(and(eq(goals.userId, userId), inArray(goals.doneEventId, [...ids])))\n  return naming.length > 0\n}'
      const RULE = 'keep ? [notGoalDoneEvent(userId)] : []'
      const WHERE = 'and(eq(events.userId, userId), inArray(events.id, [...ids]), ...goalRule)'
      const TAIL = '.returning({ id: events.id })'
      /** Lines 11-14: the rule on line 12, the UPDATE on line 13. */
      const callerFn = (rule = RULE, where = WHERE, tail = TAIL, binding = 'const') =>
        `async function updateStatus(userId: string, ids: readonly string[], keep: boolean) {\n  ${binding} goalRule = ${rule}\n  return db.update(events).set({ status: 'pending' }).where(${where})${tail}\n}`
      /** Lines 15-20: `updateStatus` on line 17, `anyGoalDoneEvent` on line 17 too. */
      const ENTRY_FN =
        "export async function saveDayCheckInFor(userId: string, input: unknown) {\n  const ids = parse(input)\n  if ((await updateStatus(userId, ids, true)).length === 0) return (await anyGoalDoneEvent(userId, ids)) ? 'goal' : 'window'\n  logger.info({ userId }, 'saved')\n  return ids\n}"
      interface Parts {
        readonly imports?: string
        readonly guard?: string
        readonly reader?: string
        readonly caller?: string
        readonly entry?: string
      }
      /** The fixture file, then `rest` from line 21. */
      const source = (rest = '', parts: Parts = {}) =>
        [
          parts.imports ?? IMPORTS,
          parts.guard ?? GUARD_FN,
          parts.reader ?? READER_FN,
          parts.caller ?? callerFn(),
          parts.entry ?? ENTRY_FN,
          rest,
        ].join('\n')

      const escape = (line: number) =>
        `goals is referenced outside notGoalDoneEvent and anyGoalDoneEvent at line ${line}`
      const declared = (name: string, line: number) =>
        `${name} must be declared exactly as pinned, over its pinned imports, at line ${line}`
      const guardCall = (line: number) =>
        `notGoalDoneEvent may be called only in updateStatus, with that function's own user id parameter, at line ${line}`
      const unfolded = (line: number) =>
        `notGoalDoneEvent may only be folded into a condition, never be a value of its own, at line ${line}`
      const callerEscape = (line: number) =>
        `updateStatus may not be exported, and may be named only as the callee of a direct call, at line ${line}`
      const entryCall = (name: string, line: number) =>
        `${name} may be called only in saveDayCheckInFor, with that function's own user id parameter first, at line ${line}`

      it('passes the clean file', () => {
        expect(check(source())).toBeUndefined()
      })

      it('holds exactly the check-ins reads, and leaves them out of the walk allowances', () => {
        expect([...HELD_GOAL_READS.keys()]).toEqual([checkIns])
        expect(TRANSITIVE_ALLOWED_TABLES.has(checkIns)).toBe(false)
      })

      it('fails a walk that reaches the real file on its goals import', () => {
        expect(
          run({
            [consumer]: "import { saveDayCheckInFor } from '@/server/core/check-ins'",
            [checkIns]: readReal(),
            ...SCHEMA_STUB,
          }),
        ).toBe(`${consumer} -> ${checkIns} (imports or re-exports goals from @/db/schema)`)
      })

      it('pins the real reads in src/server/core/check-ins.ts, so the pin matches what ships', () => {
        const real = readReal()
        expect(check(real)).toBeUndefined()
        expect(real.match(/\bnotGoalDoneEvent\(/g)).toHaveLength(2)
        expect(real.match(/\banyGoalDoneEvent\(/g)).toHaveLength(2)
        expect(real.match(/\bupdateStatus\(/g)).toHaveLength(5)
        expect(real).toContain(
          'const goalRule = rules.keepGoalState ? [notGoalDoneEvent(userId)] : []',
        )
        expect(real.match(/\.\.\.goalRule\b/g)).toHaveLength(1)
      })

      it.each([
        ['an exported constant', source('export const t = goals'), 21],
        [
          'a third function reading a goal column',
          source(
            'function titles(userId: string) {\n  return db.select({ title: goals.title }).from(goals).where(eq(goals.userId, userId))\n}',
          ),
          22,
        ],
        ['the guard exported', source('', { guard: `export ${GUARD_FN}` }), 5],
        ['the guard aliased', source('export const f = notGoalDoneEvent'), 5],
        ['the reader exported', source('', { reader: `export ${READER_FN}` }), 8],
        ['the reader bound to a copy', source('export const f = anyGoalDoneEvent.bind(null)'), 8],
      ])(
        'fails on goals referenced outside the two reads: %s, naming the line',
        (_n, file, line) => {
          expect(check(file)).toBe(escape(line))
        },
      )

      it.each([
        [
          'a goal-title predicate in the guard',
          {
            guard: GUARD_FN.replace(
              'eq(goals.userId, userId)',
              "eq(goals.userId, userId), eq(goals.title, 'x')",
            ),
          },
          '',
          'notGoalDoneEvent',
          4,
        ],
        [
          'the guard bound to a column instead of its parameter',
          { guard: GUARD_FN.replace('eq(goals.userId, userId)', 'eq(goals.userId, goals.userId)') },
          '',
          'notGoalDoneEvent',
          4,
        ],
        [
          'a goal title selected by the reader',
          { reader: READER_FN.replace('eventId: goals.doneEventId', 'eventId: goals.title') },
          '',
          'anyGoalDoneEvent',
          7,
        ],
        [
          'a reader that hands back its rows',
          { reader: READER_FN.replace('naming.length > 0', 'naming') },
          '',
          'anyGoalDoneEvent',
          7,
        ],
        [
          'and rebound in the file',
          {},
          'const and = (...xs: unknown[]) => xs[0]',
          'notGoalDoneEvent',
          4,
        ],
        [
          'and imported as another drizzle builder',
          { imports: IMPORTS.replace('{ and,', '{ or as and,') },
          '',
          'notGoalDoneEvent',
          4,
        ],
        [
          'goals naming another schema table',
          {
            imports: IMPORTS.replace(
              '{ events, goals }',
              '{ events, goals as g, measures as goals }',
            ),
          },
          '',
          'notGoalDoneEvent',
          4,
        ],
        [
          'db from another module',
          { imports: IMPORTS.replace("from '@/db'", "from '@/lib/other-db'") },
          '',
          'notGoalDoneEvent',
          4,
        ],
      ])('fails on %s, naming the declaration line', (_n, parts, rest, name, line) => {
        expect(check(source(rest, parts))).toBe(declared(name, line))
      })

      it('fails when a held read is not declared at all', () => {
        expect(check(source('', { reader: '' }))).toBe('anyGoalDoneEvent is not declared as pinned')
      })

      it.each([
        [
          'another function passing its own parameter',
          source(
            'function other(userId: string) {\n  return db.select().from(events).where(notGoalDoneEvent(userId))\n}',
          ),
          22,
        ],
        [
          'a victim id from an export (a done-event oracle)',
          source(
            'export const leak = (victim: string) => db.select({ id: events.id }).from(events).where(not(notGoalDoneEvent(victim)))',
          ),
          21,
        ],
        [
          "the caller's second parameter",
          source('', { caller: callerFn('keep ? [notGoalDoneEvent(ids[0] as string)] : []') }),
          12,
        ],
        [
          'a literal id',
          source('', { caller: callerFn("keep ? [notGoalDoneEvent('u')] : []") }),
          12,
        ],
      ])('fails on a guard call with %s, naming the line', (_n, file, line) => {
        expect(check(file)).toBe(guardCall(line))
      })

      it.each([
        [
          'a .returning() column',
          callerFn(RULE, WHERE, '.returning({ id: events.id, done: notGoalDoneEvent(userId) })'),
          '',
          13,
        ],
        [
          'the goalRule array as a column',
          callerFn(RULE, WHERE, '.returning({ id: events.id, rule: goalRule })'),
          '',
          12,
        ],
        [
          'an element of goalRule as a column',
          callerFn(RULE, WHERE, '.returning({ done: goalRule[0] })'),
          '',
          12,
        ],
        [
          'goalRule spread into an orderBy() too',
          callerFn(RULE, WHERE, '.orderBy(...goalRule)'),
          '',
          12,
        ],
        [
          'goalRule spread into a local rest wrapper (fails closed)',
          callerFn(RULE, 'wrap(...goalRule)'),
          'const wrap = (...xs: SQL[]) => and(...xs)',
          12,
        ],
        [
          'goalRule spread into a local wrapper whose first parameter folds (fails closed)',
          callerFn(RULE, 'wrap(...goalRule)'),
          'const wrap = (a: SQL) => and(a)',
          12,
        ],
        [
          'an array spread into a carrying call inside itself (fails closed)',
          callerFn('keep ? [notGoalDoneEvent(userId), not(...goalRule)] : []'),
          '',
          12,
        ],
        [
          'goalRule spread into another array',
          callerFn(RULE, 'and(eq(events.userId, userId), ...[...goalRule])'),
          '',
          12,
        ],
        ['goalRule never used', callerFn(RULE, 'eq(events.userId, userId)'), '', 12],
        ['a let goalRule', callerFn(RULE, WHERE, TAIL, 'let'), '', 12],
        [
          'goalRule bound twice in the file',
          callerFn(),
          'function other() {\n  const goalRule = 1\n  return goalRule\n}',
          12,
        ],
        [
          'the array handed to inArray()',
          callerFn(
            '[]',
            'and(inArray(events.id, keep ? [notGoalDoneEvent(userId)] : []), ...goalRule)',
          ),
          '',
          13,
        ],
        [
          'the array as the test of a conditional',
          callerFn('[notGoalDoneEvent(userId)] ? [] : []'),
          '',
          12,
        ],
      ])('fails on the bit used as %s, naming the line', (_n, caller, rest, line) => {
        expect(check(source(rest, { caller }))).toBe(unfolded(line))
      })

      it.each([
        [
          'an array literal spread in place',
          callerFn('[]', `${WHERE.slice(0, -1)}, ...[notGoalDoneEvent(userId)])`),
        ],
        [
          'a bracketed conditional spread in place',
          callerFn(
            '[]',
            'and(eq(events.userId, userId), ...(keep ? [notGoalDoneEvent(userId)] : []))',
          ),
        ],
        [
          'goalRule spread into two folds',
          callerFn(
            RULE,
            'or(and(eq(events.userId, userId), ...goalRule), and(eq(events.id, userId), ...goalRule))',
          ),
        ],
        ['a lone and() of goalRule', callerFn(RULE, 'and(...goalRule)')],
      ])('passes the bit folded through %s', (_n, caller) => {
        expect(check(source('', { caller }))).toBeUndefined()
      })

      it.each([
        ['exported in its declaration', source('', { caller: `export ${callerFn()}` }), 11],
        ['exported by name', source('export { updateStatus }'), 21],
        ['an exported alias', source('export const f = updateStatus'), 21],
      ])('fails when updateStatus escapes: %s, naming the line', (_n, file, line) => {
        expect(check(file)).toBe(callerEscape(line))
      })

      it.each([
        [
          'updateStatus handed a victim id',
          source('function other(victim: string) {\n  return updateStatus(victim, [], true)\n}'),
          'updateStatus',
          22,
        ],
        [
          'updateStatus from an exported arrow',
          source('export const d = (u: string) => updateStatus(u, [], true)'),
          'updateStatus',
          21,
        ],
        [
          'the entry owner written before the call',
          source('', {
            entry: ENTRY_FN.replace(
              'const ids = parse(input)',
              'userId = String(input)\n  const ids = parse(input)',
            ),
          }),
          'updateStatus',
          18,
        ],
        [
          'anyGoalDoneEvent handed a victim id',
          source("export const leak = (victim: string) => anyGoalDoneEvent(victim, ['e'])"),
          'anyGoalDoneEvent',
          21,
        ],
        [
          'anyGoalDoneEvent with a third argument',
          source('', {
            entry: ENTRY_FN.replace(
              'anyGoalDoneEvent(userId, ids)',
              'anyGoalDoneEvent(userId, ids, 1)',
            ),
          }),
          'anyGoalDoneEvent',
          17,
        ],
      ])('fails on %s, naming the line', (_n, file, name, line) => {
        expect(check(file)).toBe(entryCall(name, line))
      })

      it('fails the real file with the done bit selected as a column, naming the line', () => {
        const real = readReal()
        expect(real.split(TAIL)).toHaveLength(2)
        const line = real.split('\n').findIndex((each) => each.includes(TAIL)) + 1
        const mutated = real.replace(
          TAIL,
          '.returning({ id: events.id, done: notGoalDoneEvent(userId) })',
        )
        expect(check(mutated)).toBe(unfolded(line))
      })

      it('fails the real file with the guard handed another id, naming the line', () => {
        const real = readReal()
        const call = '[notGoalDoneEvent(userId)]'
        expect(real.split(call)).toHaveLength(2)
        const line = real.split('\n').findIndex((each) => each.includes(call)) + 1
        expect(check(real.replace(call, '[notGoalDoneEvent(ids[0] as string)]'))).toBe(
          guardCall(line),
        )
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

      it('is not tripped by a local declared as require', () => {
        expect(run(viaView('const require = 1\nexport const b = 2', GOAL_STUB))).toBeNull()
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

    describe('relational reads through db.query', () => {
      const DB_STUBS = { 'src/db/index.ts': 'export const db = 1', ...SCHEMA_STUB }
      const viaDb = (body: string) => run(viaView(`${DB_IMPORT}\n${body}`, DB_STUBS))

      it.each(RELATIONAL_READS)('catches %s in an intermediate', (_name, body, table, line) => {
        expect(viaDb(body)).toBe(
          `${consumer} -> ${VIEW} (reads ${table} through db.query at line ${line})`,
        )
      })

      it.each(RELATIONAL_UNFOLLOWABLE)(
        'fails closed on %s in an intermediate',
        (_name, body, reason, line) => {
          expect(viaDb(body)).toBe(
            `${consumer} -> ${VIEW} (cannot follow ${reason} at line ${line})`,
          )
        },
      )

      it.each(RELATIONAL_CLEAN)('passes the relational use %s', (body) => {
        expect(viaDb(body)).toBeNull()
      })

      it('catches a relational read in the consumer itself', () => {
        expect(
          transitiveGoalReach(
            consumer,
            `${DB_IMPORT}\nexport const r = () => db.query.goals.findMany()`,
            fixture(DB_STUBS),
          ),
        ).toBe(`${consumer} (reads goals through db.query at line 2)`)
      })

      it('catches a relational read in the allowed core/events file', () => {
        const core = 'src/server/core/events.ts'
        expect(
          run({
            [consumer]: "import { e } from '@/server/core/events'",
            [core]: `${DB_IMPORT}\nexport const r = () => db.query.goals.findMany()`,
            ...DB_STUBS,
          }),
        ).toBe(`${consumer} -> ${core} (reads goals through db.query at line 2)`)
      })
    })

    it('keys the walk on resolved files, so `.` and `../chat` both get walked', () => {
      const files = {
        [consumer]: "import '.'\nimport '../chat'",
        'src/lib/chat/index.ts': '',
        'src/lib/chat.ts': "export * from '@/server/queries/goals'",
        ...GOAL_STUB,
      }
      expect(run(files)).toBe(
        `${consumer} -> src/lib/chat.ts -> src/server/queries/goals (goal module)`,
      )
    })

    it.each([
      ['an empty import', "import {} from '@/server/queries/goals'"],
      ['an empty re-export', "export {} from '@/server/queries/goals'"],
    ])('treats %s from a goal module as a load', (_name, body) => {
      expect(run(viaView(body, GOAL_STUB))).toBe(
        `${consumer} -> ${VIEW} -> src/server/queries/goals (goal module)`,
      )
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

  it('reads the goals and measures columns, single-word ones too, from the schema', () => {
    expect(WORD_TABLE_COLUMNS.get('goals')?.columns).toEqual(
      expect.arrayContaining(['id', 'title', 'kind', 'user_id', 'done_event_id']),
    )
    expect(WORD_TABLE_COLUMNS.get('measures')?.columns).toEqual(
      expect.arrayContaining(['id', 'key', 'name', 'dimension', 'free_unit']),
    )
  })

  // #720 review: a builder with no SQL name (`title: text()`) would silently drop out of the regex.
  it('names every goals and measures column, so none drops out of the column pattern', () => {
    expect([...WORD_TABLE_COLUMNS.keys()].sort()).toEqual(['goals', 'measures'])
    for (const { columns, properties } of WORD_TABLE_COLUMNS.values()) {
      expect(properties).toBeGreaterThan(0)
      expect(columns).toHaveLength(properties)
    }
  })

  it('counts a column whose builder names no SQL column, so the check above sees it', () => {
    const schema = "export const goals = pgTable('goals', { id: text('id'), title: text() })"
    expect(wordTableColumns(schema).get('goals')).toEqual({ columns: ['id'], properties: 2 })
  })

  it('builds no empty alternative into a column pattern, so `goals.` alone is no column', () => {
    expect(goalColumnPattern('goals', []).test('goals. Title them')).toBe(false)
    expect(goalColumnPattern('goals', []).test('goals.*')).toBe(true)
    expect(goalColumnPattern('goals', ['title']).test('select goals.title')).toBe(true)
  })

  // #720 review: an unclosed `/*` used to rescan to the end of the text from every later `/*`.
  it('lexes many unclosed block comments and FROM conditions without rescanning', () => {
    expect(goalTableInSql(`goal ${'/* '.repeat(20_000)} from events e, goals`)).toBe('goals')
    expect(goalTableInSql(`goal ${'from a on x '.repeat(5_000)}`)).toBeUndefined()
    expect(goalTableInSql(`goal ${'from a b, '.repeat(5_000)}`)).toBeUndefined()
  })

  // #720 second review: a comma-list regex backtracked quadratically over repeated FROM items.
  it(
    'reads a long run of comma-list FROM items in linear time',
    () => {
      const start = performance.now()
      expect(goalTableInSql(`goal ${'from a, '.repeat(20_000)}`)).toBeUndefined()
      expect(performance.now() - start).toBeLessThan(LINEAR_SCAN_BOUND_MS)
    },
    SLOW_SCAN_TIMEOUT_MS,
  )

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

  describe('drizzle relations (none are defined, so no `with:` can load a goal table)', () => {
    it.each([
      ["import { relations } from 'drizzle-orm'", 1],
      ["import { defineRelations as d } from 'drizzle-orm'", 1],
      ["\nimport { relations } from 'drizzle-orm/relations'", 2],
      ["import * as orm from 'drizzle-orm'\nexport const r = orm.relations(users, () => ({}))", 2],
      ['export const db = drizzle(sql, { schema, relations })', 1],
      ['export const db = drizzle({ client, relations: r })', 1],
      [
        "import * as orm from 'drizzle-orm'\nconst { relations: rel } = orm\nexport const r = rel(users, () => ({}))",
        2,
      ],
      [
        "import * as orm from 'drizzle-orm'\nexport const r = orm['relations'](users, () => ({}))",
        2,
      ],
      ["import * as orm from 'drizzle-orm/relations'\nexport const all = orm", 2],
      ["import * as orm from 'drizzle-orm'\nexport const pick = (k: 'eq') => orm[k]", 2],
      ["export { relations } from 'drizzle-orm'", 1],
      ["export { defineRelations as d } from 'drizzle-orm/relations'", 1],
      ["export * from 'drizzle-orm'", 1],
      ["export * as orm from 'drizzle-orm'", 1],
      ["const { relations: r } = require('drizzle-orm')\nexport const g = r(goals, () => ({}))", 1],
      [
        "export const f = async () => {\n  const { relations: r } = await import('drizzle-orm')\n  return r\n}",
        2,
      ],
      ["const { ...all } = require('drizzle-orm')", 1],
      ["const [orm] = [require('drizzle-orm')]", 1],
      ["const orm = require('drizzle-orm')\nexport const r = orm.relations(users, () => ({}))", 2],
      ["export const r = require('drizzle-orm').relations", 1],
      ["export const r = (await import('drizzle-orm'))['relations']", 1],
      ["export const p = import('drizzle-orm').then((orm) => orm)", 1],
      ["\nexport const r = orm['relations'](users, () => ({}))", 2],
    ])('the relations scan catches %s', (source, line) => {
      expect(relationsLines(source, 'src/db/x.ts')).toEqual([line])
    })

    it.each([
      "import { eq } from 'drizzle-orm'",
      "import type { relations } from 'drizzle-orm'",
      'export const relations = new Map()',
      'export const p = { relations }',
      'export const n = (p: { relations: Map<string, string> }) => p.relations.size',
      "import * as orm from 'drizzle-orm'\nexport const e = orm.eq\nexport type O = typeof orm",
      'export const f = ({ relations }: { relations: Map<string, string> }) => relations.size',
      "export { eq, and as both } from 'drizzle-orm'",
      "export type { relations } from 'drizzle-orm'",
      "export { type relations } from 'drizzle-orm'",
      "export * from './local'",
      "const { eq } = require('drizzle-orm')\nexport const e = eq",
      "export const f = async () => (await import('drizzle-orm')).eq",
      "const orm = require('drizzle-orm')\nexport const e = orm.eq",
      "const z = require('zod')\nexport const s = z.relations",
    ])('the relations scan ignores %s', (source) => {
      expect(relationsLines(source, 'src/db/x.ts')).toEqual([])
    })

    it('src, evals and scripts define none, so the relational scan need not read `with:` yet', () => {
      const found = SCANNED_ROOTS.flatMap(sourceFiles).flatMap((file) =>
        relationsLines(readFileSync(file, 'utf8'), repoPath(file)).map(
          (line) => `${repoPath(file)}:${line}`,
        ),
      )
      expect(found).toEqual([])
    })
  })

  it.each(RELATIONAL_READS)(
    'the scan catches a relational read: %s',
    (_name, body, table, line) => {
      expect(goalReach(`${DB_IMPORT}\n${body}`)).toBe(
        `reads ${table} through db.query at line ${line}`,
      )
    },
  )

  it.each(RELATIONAL_UNFOLLOWABLE)(
    'the scan fails closed on a relational load it cannot follow: %s',
    (_name, body, reason, line) => {
      expect(goalReach(`${DB_IMPORT}\n${body}`)).toBe(`cannot follow ${reason} at line ${line}`)
    },
  )

  it.each(RELATIONAL_CLEAN)('the scan ignores the relational use %s', (body) => {
    expect(goalReach(`${DB_IMPORT}\n${body}`)).toBeNull()
  })
})
