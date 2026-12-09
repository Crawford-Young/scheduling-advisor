import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// cybond-specs#39 slice 1: goals, measures and their entries are the owner's
// private data. No friend, profile, search or Cy module reads them (sharing is
// slice 5, through one field-by-field query), so none of those modules may
// import the owner-only goal modules or name the goal tables from the schema.
// Cy's read tool (slice 4) arrives only through `src/server/queries/cy-goals.ts`,
// a session-bound module whose shapes are built field by field. The check is import-based rather than a bare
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

/** A file's source as the scan reads it: the card's one allowed import removed. */
function scannedSource(file: string): string {
  const source = readFileSync(file, 'utf8')
  return path.relative(ROOT, file) === CONFIRM_CARD ? source.replace(CONFIRM_IMPORT, '') : source
}

/** The owner-only goal modules (queries, actions, habit links, check-in values, batch writes). */
const GOAL_MODULE =
  /(?:from|import\()\s*['"]@\/server\/(?:queries\/goals|actions\/(?:goals|goal-links|measures|check-in-measures)|goal-writes)['"]/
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
function goalReach(source: string): string | null {
  if (GOAL_MODULE.test(source)) return 'imports a goal module'
  const tables = importedGoalTables(source)
  if (tables.length > 0) return `imports ${tables.join(', ')} from @/db/schema`
  if (SCHEMA_MEMBER.test(source)) return 'reads a goal table through schema.*'
  if (RAW_TABLE.test(source)) return 'names a goal table in SQL'
  return null
}

function sourceFiles(relative: string): string[] {
  const full = path.join(ROOT, relative)
  if (statSync(full).isFile()) return [full]
  return readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('goals privacy', () => {
  it.each(CROSS_USER_AND_CY_PATHS)('%s exists (the scan is not vacuous)', (relative) => {
    expect(existsSync(path.join(ROOT, relative))).toBe(true)
    expect(sourceFiles(relative).length).toBeGreaterThan(0)
  })

  it('no cross-user or Cy module reaches goals, measures or entries', () => {
    const offending = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles).flatMap((file) => {
      const reason = goalReach(scannedSource(file))
      return reason === null ? [] : [`${path.relative(ROOT, file)}: ${reason}`]
    })
    expect(offending).toEqual([])
  })

  it("the confirm card's one goal import is logMeasureEntry, and no other chat file has it", () => {
    const card = readFileSync(path.join(ROOT, CONFIRM_CARD), 'utf8')
    expect(card.split(CONFIRM_IMPORT)).toHaveLength(2)
    expect(goalReach(card.replace(CONFIRM_IMPORT, ''))).toBeNull()
    const importers = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles)
      .filter((file) => /['"]@\/server\/actions\/measures['"]/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(ROOT, file))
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
      .filter((file) => /['"]@\/server\/queries\/cy-goals['"]/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(ROOT, file))
    expect(readers).toEqual(['src/lib/chat/tools.ts'])
  })

  it.each([
    "import { getGoals } from '@/server/queries/goals'",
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
