import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sessionItemSchema } from '@/lib/schemas/session-plan'
import { BODYWEIGHT_LADDERS, isHigherRung, nextRung, previousRung } from './bodyweight-ladders'

// The built-in bodyweight ladders, easiest rung first. Shape under test:
// a list of ladders, each a list of `{ name, cues }` rungs.

const EXPECTED_NAMES: readonly (readonly string[])[] = [
  [
    'Wall push-up',
    'Incline push-up',
    'Knee push-up',
    'Push-up',
    'Close-grip push-up',
    'Decline push-up',
  ],
  ['Chair squat', 'Bodyweight squat', 'Pause squat'],
  ['Band-assisted pull-up', 'Negative pull-up', 'Chin-up', 'Pull-up'],
  ['Incline row', 'Inverted row', 'Feet-elevated row'],
  ['Glute bridge', 'Feet-elevated glute bridge'],
  ['Bench dip', 'Parallel bar dip'],
]

/** Case, hyphens or spaces, and a trailing plural "s" do not tell two names apart. */
function normalized(name: string): string {
  return name.toLowerCase().replaceAll('-', ' ').replace(/s$/, '')
}

describe('BODYWEIGHT_LADDERS', () => {
  it('holds exactly the ladders, each easiest first', () => {
    const names = BODYWEIGHT_LADDERS.map((ladder) => ladder.map((rung) => rung.name))
    expect([...names].sort()).toEqual([...EXPECTED_NAMES].sort())
  })

  it('puts no name on two rungs or two ladders', () => {
    const names = BODYWEIGHT_LADDERS.flatMap((ladder) =>
      ladder.map((rung) => normalized(rung.name)),
    )
    expect(names.length).toBeGreaterThan(0)
    expect(new Set(names).size).toBe(names.length)
  })

  it('gives every rung its own cues, ones a session item accepts', () => {
    for (const rung of BODYWEIGHT_LADDERS.flat()) {
      expect(rung.cues.length, rung.name).toBeGreaterThan(0)
      const parsed = sessionItemSchema.safeParse({
        id: 'x',
        name: rung.name,
        variant: rung.name,
        cues: [...rung.cues],
        dose: { kind: 'sets', sets: 1, repsMin: 1, repsMax: 1, restSec: 0 },
      })
      expect(parsed.success, rung.name).toBe(true)
    }
  })

  it('is client-safe: no database, auth or server import', () => {
    const source = readFileSync(join(__dirname, 'bodyweight-ladders.ts'), 'utf8')
    expect(source).not.toMatch(/from ['"](?:@\/(?:db|auth|server)|drizzle-orm|server-only)/)
  })
})

describe('the rung before and after a move', () => {
  it('previousRung steps down each ladder and stops on its first rung', () => {
    for (const ladder of BODYWEIGHT_LADDERS) {
      expect(ladder.map((rung) => previousRung(rung.name))).toEqual([
        undefined,
        ...ladder.slice(0, -1),
      ])
    }
  })

  it('nextRung steps up each ladder and stops on its last rung', () => {
    for (const ladder of BODYWEIGHT_LADDERS) {
      expect(ladder.map((rung) => nextRung(rung.name))).toEqual([...ladder.slice(1), undefined])
    }
  })

  it.each([
    ['PUSH UPS', 'Knee push-up', 'Close-grip push-up'],
    ['bodyweight squats', 'Chair squat', 'Pause squat'],
    ['chin ups', 'Negative pull-up', 'Pull-up'],
  ])('reads %s whatever its case, hyphens or plural', (name, before, after) => {
    expect(previousRung(name)?.name).toBe(before)
    expect(nextRung(name)?.name).toBe(after)
  })

  // A plain "Squat" is as often a barbell one, which must not become a pause squat.
  it.each(['Squat', 'squats'])('puts %s on no ladder', (name) => {
    expect(previousRung(name)).toBeUndefined()
    expect(nextRung(name)).toBeUndefined()
  })

  it('answers nothing for a move on no ladder', () => {
    expect(previousRung('Bear crawl')).toBeUndefined()
    expect(nextRung('Bear crawl')).toBeUndefined()
    // The control: a known move has both.
    expect(previousRung('Push-up')).toBeDefined()
    expect(nextRung('Push-up')).toBeDefined()
  })
})

describe('isHigherRung', () => {
  it.each<[string, string, boolean]>([
    ['Push-up', 'Knee push-up', true],
    ['decline push ups', 'Wall push-up', true],
    ['Knee push-up', 'Push-up', false],
    ['Push-up', 'Push ups', false],
    ['Pause squat', 'Wall push-up', false],
    ['Bear crawl', 'Wall push-up', false],
    ['Push-up', 'Bear crawl', false],
  ])('reads whether %s is above %s', (a, b, expected) => {
    expect(isHigherRung(a, b)).toBe(expected)
  })
})
