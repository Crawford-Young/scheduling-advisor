// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'

// addGear's INSERT ... SELECT as the SQL that would reach Postgres (#758,
// #786). gear.test.ts mocks drizzle and the schema, so it cannot see the SQL
// itself. Here the real drizzle `sql` renders on the pg-proxy driver, in the
// style of src/server/guarded-generation.sql.test.ts; `respond` plays the
// database. The insert names four columns and never the old
// `activity_group`, which its default fills (migration 0060) until the
// contract migration drops it; drizzle's own insert builder names every
// declared column, so the statement is written with `sql`.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  // neon-http's `execute` answers `{ rows }`; pg-proxy's answers the rows.
  const execute = async (query: Parameters<typeof db.execute>[0]): Promise<unknown> => ({
    rows: await db.execute(query),
  })
  return { db: { execute, select: db.select.bind(db) } }
})

import { getTableColumns } from 'drizzle-orm'
import { auth } from '@/auth'
import { userGear } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { addGear } from '@/server/actions/gear'

const USER = 'user-a'
const GEAR_ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const SERIES_ID = '0d9a3e52-4c1b-4f7e-9a51-6f2b8c3d4e5f'
const INSERT_COLUMNS = ['user_id', 'name', 'name_key', 'series_id']
const REPO_ROOT = join(__dirname, '../../../..')
/** App code that may name the old column: the schema declares it while the DB has it. */
const DECLARES_THE_COLUMN = ['src/db/schema.ts']
const SOURCE = /\.(ts|tsx|mjs)$/
const TEST = /\.test\.(ts|tsx)$/
const OLD_COLUMN = /activity_group|activityGroup/
/**
 * Drizzle forms that name every user_gear column, the old one included, without
 * the text saying so: a fieldless select, the insert builder, a bare returning,
 * the relational query, the whole column set, the table as a selected value,
 * and an aliased import the other patterns would not see.
 */
const WHOLE_ROW_USES: readonly RegExp[] = [
  /\.select(?:Distinct)?\(\s*\)\s*\.from\(\s*(?:\w+\.)?userGear\b/,
  /\.insert\(\s*(?:\w+\.)?userGear\b/,
  // The chain up to the next statement: a blank line, `await`/`return`/a declaration, or `db.`.
  /\.(?:update|delete)\(\s*(?:\w+\.)?userGear\s*\)(?:(?!\n\s*\n|\b(?:await|return|const|let|db|tx)\b)[\s\S])*?\.returning\(\s*\)/,
  /\bquery\.userGear\b/,
  /\bgetTableColumns\(\s*(?:\w+\.)?userGear\b/,
  /\.select\w*\(\s*\{[^)]*?\b(?:\w+\.)?userGear\s*[,}]/,
  /\buserGear\s+as\s+\w/,
]

/** The one insert sent, its whitespace folded to single spaces. */
function theInsert(): Call {
  const inserts = proxy.calls.filter((call) => call.sql.trim().startsWith('insert into'))
  expect(inserts).toHaveLength(1)
  return { ...inserts[0]!, sql: inserts[0]!.sql.replace(/\s+/g, ' ').trim() }
}

/**
 * Every source file under a directory, as a repo-relative path with forward
 * slashes on every platform; tests and migrations left out.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: 'utf8' })
    .map((file) => join(dir, file).split(sep).join('/'))
    .filter((file) => SOURCE.test(file) && !TEST.test(file))
    .filter((file) => !file.startsWith('src/db/migrations/'))
}

/** Whether a source text uses drizzle in a way that names every user_gear column. */
function usesWholeRow(source: string): boolean {
  return WHOLE_ROW_USES.some((pattern) => pattern.test(source))
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = ({ sql }) =>
    sql.trim().startsWith('insert into') ? [{ id: GEAR_ID, name: 'Yoga mat', series_id: null }] : []
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})

it('sends one INSERT ... SELECT naming four columns, never activity_group', async () => {
  const result = await addGear({ name: 'Yoga mat' })

  expect(logger.error).not.toHaveBeenCalled()
  expect(result).toEqual({ data: { id: GEAR_ID, name: 'Yoga mat', seriesId: null } })
  const insert = theInsert()
  expect(insert.sql).toContain(
    'insert into "user_gear" ("user_id", "name", "name_key", "series_id") ' +
      'select "users"."id", $1::text, $2::text, $3::uuid from "users" where',
  )
  expect(insert.sql).toMatch(
    / on conflict \("user_id", "name_key"\) do nothing returning "id", "name", "series_id"$/,
  )
  expect(insert.sql).not.toContain('activity_group')
  expect(insert.params).not.toContain('other')
})

it('leaves out only columns the database fills itself', () => {
  const omitted = Object.values(getTableColumns(userGear)).filter(
    (column) => !INSERT_COLUMNS.includes(column.name),
  )

  expect(omitted.map((column) => column.name)).toEqual(['id', 'activity_group', 'created_at'])
  for (const column of omitted) {
    // A database-side DEFAULT, not a JS-side $defaultFn, which a raw insert never runs.
    expect(column.default, column.name).toBeDefined()
    expect(column.defaultFn, column.name).toBeUndefined()
  }
  expect(userGear.activityGroup.default).toBe('other')
})

it('files an item sent with no series under Other: a null series id', async () => {
  await addGear({ name: 'Yoga mat' })

  const insert = theInsert()
  expect(insert.params.slice(0, 3)).toEqual(['Yoga mat', 'yoga mat', null])
  // No series named, so no series guard.
  expect(insert.sql).not.toContain('"event_series"')
})

it("binds a named series to the caller's own marked row inside the same statement", async () => {
  proxy.respond = ({ sql }) =>
    sql.trim().startsWith('insert into')
      ? [{ id: GEAR_ID, name: 'Yoga mat', series_id: SERIES_ID }]
      : []

  const result = await addGear({ name: 'Yoga mat', seriesId: SERIES_ID })

  expect(result).toEqual({ data: { id: GEAR_ID, name: 'Yoga mat', seriesId: SERIES_ID } })
  const insert = theInsert()
  const guard =
    /and exists \(select "id" from "event_series" where \("event_series"\."id" = \$(\d+) and "event_series"\."user_id" = \$(\d+) and "event_series"\."uses_gear" = \$(\d+)\)\)\)/.exec(
      insert.sql,
    )
  expect(guard).not.toBeNull()
  const [, idAt, userAt, marked] = guard!
  expect(insert.params[Number(idAt) - 1]).toBe(SERIES_ID)
  expect(insert.params[Number(userAt) - 1]).toBe(USER)
  expect(insert.params[Number(marked) - 1]).toBe(true)
  expect(insert.params[2]).toBe(SERIES_ID)
})

it.each([
  'db.select().from(userGear)',
  'db\n    .select()\n    .from(userGear)\n    .where(eq(userGear.userId, userId))',
  'db.selectDistinct().from(schema.userGear)',
  'db.insert(userGear).values(row)',
  'db.update(userGear).set({ name }).where(eq(userGear.id, id)).returning()',
  'db\n    .delete(userGear)\n    .where(eq(userGear.id, id))\n    .returning()',
  'db.query.userGear.findMany()',
  'const columns = getTableColumns(userGear)',
  'db.select({ gear: userGear, title: eventSeries.title }).from(userGear)',
  'db.select({ userGear }).from(userGear)',
  "import { userGear as gear } from '@/db/schema'",
])('the scan sees a whole-row use: %s', (source) => {
  expect(usesWholeRow(source)).toBe(true)
})

it.each([
  'db.select({ id: userGear.id, name: userGear.name }).from(userGear)',
  'db.select({ n: count() }).from(userGear).where(eq(userGear.userId, userId))',
  'await db.delete(userGear).where(eq(userGear.id, id))\n  await db.delete(eventSeries).returning()',
  'db.update(userGear).set({ name }).returning({ id: userGear.id })',
  'insert into ${userGear} (${INSERTED_COLUMNS})',
  "import { eventSeries, userGear, users } from '@/db/schema'",
])('the scan passes a use naming its columns: %s', (source) => {
  expect(usesWholeRow(source)).toBe(false)
})

it('no app code but the schema names the old column, so the contract migration can drop it', () => {
  const files = [...sourceFiles('src'), ...sourceFiles('scripts')]
  const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

  expect(files).toContain('src/server/actions/gear.ts')
  expect(files.filter((file) => OLD_COLUMN.test(read(file)))).toEqual(DECLARES_THE_COLUMN)
  // Nor by a drizzle form that names every column without spelling one out.
  expect(files.filter((file) => usesWholeRow(read(file)))).toEqual([])
})
