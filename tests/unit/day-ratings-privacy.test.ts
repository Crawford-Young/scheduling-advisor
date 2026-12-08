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

  // The day note (migration 0039) is stricter than the rating: one owner-only
  // query may read it, and no read of day_ratings may select whole rows, so a
  // new column can never ride along into a shape built elsewhere.
  describe('the day note', () => {
    const NOTE_READERS = ['src/server/queries/day-ratings.ts']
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
    const NOTE_NAMES = /\b(?:dayRatings\.note|getYourDays|MAX_DAY_NOTE_LENGTH|dayNoteSchema)\b/
    const WHOLE_ROW_READ =
      /select\(\s*\)\s*\.from\(\s*dayRatings\b|query\.dayRatings\b|getTableColumns\(\s*dayRatings\b/

    function filesNaming(paths: readonly string[], pattern: RegExp): string[] {
      return paths
        .flatMap(sourceFiles)
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map((file) => path.relative(ROOT, file))
    }

    it('is selected by the owner’s Your days query and by nothing else in src', () => {
      expect(filesNaming(['src'], /\bdayRatings\.note\b/)).toEqual(NOTE_READERS)
    })

    it('no read of day_ratings selects whole rows', () => {
      expect(filesNaming(['src'], WHOLE_ROW_READ)).toEqual([])
      expect(WHOLE_ROW_READ.test('db.select().from(dayRatings)')).toBe(true)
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

    it('the profile and friend shapes exclude the note', () => {
      expect(PROFILE_AND_FRIEND_PATHS.length).toBeGreaterThan(0)
      expect(filesNaming(PROFILE_AND_FRIEND_PATHS, NOTE_NAMES)).toEqual([])
    })

    it('the pattern catches each note name', () => {
      for (const name of ['dayRatings.note', 'getYourDays', 'MAX_DAY_NOTE_LENGTH']) {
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
