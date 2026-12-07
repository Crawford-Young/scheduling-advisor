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

  it('the pattern catches each private name', () => {
    for (const name of ['dayRatings', 'day_ratings', 'birthYear', 'birth_year', 'getYourDays']) {
      expect(PRIVATE_NAMES.test(`select ${name} from`)).toBe(true)
    }
    expect(PRIVATE_NAMES.test('rating')).toBe(false)
  })
})
