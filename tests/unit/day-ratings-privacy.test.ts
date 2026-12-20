import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// cybond-specs#34: day ratings and the birth year are the owner's private data.
// They never appear on a friend or profile view, and Cy does not read them
// (a later, user-asked slice may). Every module that builds a cross-user
// shape, or a Cy prompt or context, must not name them at all; the owner-only
// reads live in src/server/queries/day-ratings.ts.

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
  // Cy: the chat route, its prompt and context builders.
  'src/app/api/chat',
  'src/lib/chat',
] as const

const PRIVATE_NAMES =
  /\b(?:dayRatings|day_ratings|birthYear|birth_year|getYourDays|getAllDayRatings)\b/

function sourceFiles(relative: string): string[] {
  const full = path.join(ROOT, relative)
  if (statSync(full).isFile()) return [full]
  return readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('day ratings privacy', () => {
  it.each(CROSS_USER_AND_CY_PATHS)('%s exists (the scan is not vacuous)', (relative) => {
    expect(existsSync(path.join(ROOT, relative))).toBe(true)
    expect(sourceFiles(relative).length).toBeGreaterThan(0)
  })

  it('no cross-user or Cy module names ratings or the birth year', () => {
    const offending = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          PRIVATE_NAMES.test(line) ? [`${path.relative(ROOT, file)}:${index + 1}`] : [],
        ),
    )
    expect(offending).toEqual([])
  })

  // The day note (migration 0039) is stricter than the rating: only the owner's
  // own query module and the owner's own `readDayNote` action may read it, and
  // no read of day_ratings may select whole rows, so a new column can never
  // ride along into a shape built elsewhere.
  describe('the day note', () => {
    // Both bind the session user from auth() and take no user id. What the
    // client does supply is the date (`readDayNote`) and, on the write, the
    // date, the rating and the note text (`setDayRating`).
    const NOTE_READERS = ['src/server/actions/day-ratings.ts', 'src/server/queries/day-ratings.ts']
    // The Cy surfaces beyond the paths above: the chat pages and components,
    // plus the one day-ratings read a chat page makes (the check-in prefill).
    const CY_PATHS = [
      'src/app/api/chat',
      'src/lib/chat',
      'src/app/(app)/chat',
      'src/components/chat',
      'src/lib/day-check-in.ts',
      'src/server/queries/day-reflection.ts',
    ]
    const PROFILE_AND_FRIEND_PATHS = CROSS_USER_AND_CY_PATHS.filter(
      (relative) => !CY_PATHS.includes(relative),
    )
    // The note's column, its reader and the reader's module: a Cy, profile or
    // friend module may name none of them (so it cannot import the reader either).
    const NOTE_NAMES =
      /\b(?:dayRatings\s*\??\.\s*note|getYourDays|getDayNote|readDayNote|MAX_DAY_NOTE_LENGTH|dayNoteSchema)\b|queries\/day-ratings\b/

    // Every file that may name the table at all, by any spelling: a named or
    // namespace import (`schema.dayRatings`), `db.query.dayRatings`, raw SQL.
    // A new module reading the table fails here until it is added, on purpose.
    const TABLE_DEFINITION = 'src/db/schema.ts'
    const TABLE_USERS = [
      'src/server/actions/day-ratings.ts',
      'src/server/core/day-ratings.ts',
      // The MCP read core: `date` and `rating` only, never the note.
      'src/server/core/reads.ts',
      'src/server/queries/day-ratings.ts',
      'src/server/queries/day-reflection.ts',
    ]
    const TABLE_NAMES = /\b(?:dayRatings|day_ratings)\b/

    // Inside the files that use the table, every shape that could carry the
    // note without naming `dayRatings.note`. They hold no such shape for any
    // table today, so the patterns need not work out which table a line is on.
    const UNSAFE_TABLE_USES: readonly (readonly [string, RegExp])[] = [
      ['a whole-row select', /\.select\(\s*\)/],
      ['a whole-row returning', /\.returning\(\s*\)/],
      ['a relational query', /\bquery\s*\.\s*dayRatings\b/],
      ['every column at once', /\bgetTableColumns\b/],
      ['bracket access to a column', /\bdayRatings\s*\??\.?\s*\[/],
      [
        'an alias, destructure or spread',
        /=\s*dayRatings\b(?!\s*\.)|\bdayRatings\s+as\b|\.\.\.\s*dayRatings\b/,
      ],
      ['raw SQL', /\bsql\s*[`<(.]/],
    ]

    function unsafeUses(source: string): string[] {
      return UNSAFE_TABLE_USES.filter(([, pattern]) => pattern.test(source)).map(([name]) => name)
    }

    const WHOLE_ROW_READ =
      /select\(\s*\)\s*\.from\(\s*(?:\w+\s*\.\s*)?dayRatings\b|query\.dayRatings\b|getTableColumns\(\s*(?:\w+\s*\.\s*)?dayRatings\b/

    function filesNaming(paths: readonly string[], pattern: RegExp): string[] {
      return paths
        .flatMap(sourceFiles)
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map((file) => path.relative(ROOT, file))
    }

    it('is selected by the owner’s own query module and action and by nothing else in src', () => {
      expect(filesNaming(['src'], /\bdayRatings\s*\??\.\s*note\b/).sort()).toEqual(NOTE_READERS)
    })

    it('the table is named only by its definition and the listed files', () => {
      expect(filesNaming(['src'], TABLE_NAMES).sort()).toEqual(
        [TABLE_DEFINITION, ...TABLE_USERS].sort(),
      )
      // The spellings a new module could use.
      for (const use of [
        'db.select().from(schema.dayRatings)',
        "import { dayRatings as days } from '@/db/schema'",
        'db.query.dayRatings.findMany()',
        "db.query['dayRatings']",
        'sql`select note from day_ratings`',
      ]) {
        expect(TABLE_NAMES.test(use)).toBe(true)
      }
      expect(TABLE_NAMES.test('dayRatingsPrivacy')).toBe(false)
    })

    // The read core orders its event search with raw SQL, so the blanket
    // "no raw SQL" rule cannot hold for the file. Each of its templates is
    // checked instead: none may name this table or a note.
    const RAW_SQL_FILE = 'src/server/core/reads.ts'
    // A typed template (sql<T>`...`) is a template too.
    const SQL_TEMPLATE = /\bsql(?:<[^>`]*>)?`[^`]*`/g
    const NOTE_IN_SQL = /note|day_?ratings/i

    it.each(TABLE_USERS)('%s uses the table only field by field', (relative) => {
      const source = readFileSync(path.join(ROOT, relative), 'utf8')
      if (relative !== RAW_SQL_FILE) {
        expect(unsafeUses(source)).toEqual([])
        return
      }
      expect(unsafeUses(source)).toEqual(['raw SQL'])
      const templates = source.match(SQL_TEMPLATE) ?? []
      // Every raw SQL use is a template this test can read: no `sql.raw(`, no `sql(`.
      expect(templates.length).toBe(source.match(/\bsql\s*[`<(.]/g)?.length)
      expect(templates.filter((template) => NOTE_IN_SQL.test(template))).toEqual([])
    })

    it('the raw SQL check catches a template that reaches the note', () => {
      expect(NOTE_IN_SQL.test('sql`select note from day_ratings`')).toBe(true)
      expect(NOTE_IN_SQL.test('sql`${dayRatings}.*`')).toBe(true)
      expect(NOTE_IN_SQL.test('sql`${events.startAt} IS NULL`')).toBe(false)
      expect('sql<Date | null>`min(${events.startAt})`'.match(SQL_TEMPLATE)).toHaveLength(1)
    })

    it('the unsafe-use patterns catch each way round the note’s name', () => {
      const caught: readonly (readonly [string, string])[] = [
        ['db.select().from(dayRatings)', 'a whole-row select'],
        ['db\n  .select()\n  .from(schema.dayRatings)', 'a whole-row select'],
        ['.onConflictDoUpdate({ set })\n      .returning()', 'a whole-row returning'],
        ['db.query.dayRatings.findFirst()', 'a relational query'],
        ['getTableColumns(dayRatings)', 'every column at once'],
        ["dayRatings['note']", 'bracket access to a column'],
        ['const { note: noteColumn } = dayRatings', 'an alias, destructure or spread'],
        ['const table = dayRatings\n', 'an alias, destructure or spread'],
        ["import { dayRatings as days } from '@/db/schema'", 'an alias, destructure or spread'],
        ['{ ...dayRatings }', 'an alias, destructure or spread'],
        ['note: sql<string>`"note"`', 'raw SQL'],
        ['sql`select * from day_ratings`', 'raw SQL'],
      ]
      for (const [source, name] of caught) expect(unsafeUses(source)).toContain(name)
      expect(
        unsafeUses(
          'const day = dayRatings.date\ndb.select({ rating: dayRatings.rating }).from(dayRatings)\n' +
            '  .returning({ date: dayRatings.date })',
        ),
      ).toEqual([])
    })

    it('no read of day_ratings selects whole rows', () => {
      expect(filesNaming(['src'], WHOLE_ROW_READ)).toEqual([])
      expect(WHOLE_ROW_READ.test('db.select().from(dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.select().from(schema.dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db\n  .select()\n  .from(dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.query.dayRatings.findMany()')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.select({ rating: dayRatings.rating }).from(dayRatings)')).toBe(
        false,
      )
    })

    it.each(CY_PATHS)('%s exists (the Cy scan is not vacuous)', (relative) => {
      expect(sourceFiles(relative).length).toBeGreaterThan(0)
    })

    it('Cy context does not contain the note: no Cy module can name it or its reader', () => {
      expect(filesNaming(CY_PATHS, NOTE_NAMES)).toEqual([])
    })

    // The MCP server and its read core answer an outside client: the read core
    // returns a day's `date` and `rating` only, and no MCP module may name the
    // note, its reader or the reader's module.
    const MCP_PATHS = ['src/server/mcp', 'src/server/core/reads.ts']

    it.each(MCP_PATHS)('%s exists (the MCP scan is not vacuous)', (relative) => {
      expect(sourceFiles(relative).length).toBeGreaterThan(0)
    })

    it('the MCP server and its read core do not name the note or its reader', () => {
      expect(filesNaming(MCP_PATHS, NOTE_NAMES)).toEqual([])
    })

    it('the profile and friend shapes exclude the note', () => {
      expect(PROFILE_AND_FRIEND_PATHS.length).toBeGreaterThan(0)
      expect(filesNaming(PROFILE_AND_FRIEND_PATHS, NOTE_NAMES)).toEqual([])
    })

    it('the pattern catches each note name', () => {
      for (const name of [
        'dayRatings.note',
        'dayRatings\n  .note',
        'getYourDays',
        'getDayNote',
        'readDayNote',
        'MAX_DAY_NOTE_LENGTH',
        'dayNoteSchema',
        "from '@/server/queries/day-ratings'",
      ]) {
        expect(NOTE_NAMES.test(`use ${name} here`)).toBe(true)
      }
      expect(NOTE_NAMES.test('note')).toBe(false)
    })
  })

  it('the pattern catches each private name', () => {
    for (const name of ['dayRatings', 'day_ratings', 'birthYear', 'birth_year', 'getYourDays']) {
      expect(PRIVATE_NAMES.test(`select ${name} from`)).toBe(true)
    }
    expect(PRIVATE_NAMES.test('rating')).toBe(false)
  })
})
