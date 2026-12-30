import { afterEach, describe, expect, it, vi } from 'vitest'

// Seeded walks of a series and its sessions (series-sharing-walk.ts), against a
// real Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests"). A
// save that leaves the upcoming sessions as they are opens none of them, in any
// part, whatever else it changes; and sharing them too changes what the sessions
// share and nothing else, but for the last sessions a rule moved past the window:
// a save that keeps their sharing makes them itself, one that shares leaves them to
// the night. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { HORIZON_WEEKS } from '@/lib/series-generation'
import { bareRow, sharingWalk, type Turn, type WalkRow } from './series-sharing-walk'

const SEEDS = 24
const FIRST_SEED = 1000
const SEEDS_SHARED = 6
const WALK_TIMEOUT_MS = 120_000
const WINDOW_MS = HORIZON_WEEKS * 7 * 86_400_000
const STRICTNESS = { public: 0, friends: 1, busy: 2, private: 3 } as const

/** The parts `row` shows that `held` does not. */
function openedOver(row: WalkRow, held: WalkRow): string[] {
  const shared = new Map(held.details.map((block) => [block.id, block.shared]))
  return [
    ...(STRICTNESS[row.visibility] < STRICTNESS[held.visibility] ? ['level'] : []),
    ...(row.locationVisible && !held.locationVisible ? ['location'] : []),
    ...(row.descriptionVisible && !held.descriptionVisible ? ['description'] : []),
    ...row.details
      .filter(({ id, shared: shows }) => shows && shared.get(id) === false)
      .map(({ id }) => id),
  ]
}

/** Every upcoming session a save opened: the same row, or the one now at its start. */
function openedBy({ did, now, before, after }: Turn): string[] {
  const upcoming = before.filter(({ startAt }) => +startAt! > now)
  return after
    .filter(({ startAt }) => +startAt! > now)
    .flatMap((row) => {
      const same = upcoming.filter(({ id }) => id === row.id)
      const stoodFor =
        same.length > 0 ? same : upcoming.filter(({ startAt }) => +startAt! === +row.startAt!)
      return stoodFor.flatMap((held) =>
        openedOver(row, held).map((part) => `${part} ${row.startAt!.toISOString()} by ${did}`),
      )
    })
}

/** A walk without what its sessions share. */
const bareWalk = (turns: readonly Turn[]): unknown[] =>
  turns.map(({ did, answer, after }) => ({ did, answer, rows: after.map(bareRow) }))

/** The kept walk with no session past the window that the walk sharing them has yet to make. */
const withinWindow = (kept: readonly Turn[], shared: readonly Turn[]): Turn[] =>
  kept.map((turn, index) => {
    const made = new Set(shared[index]?.after.map(bareRow))
    const windowEnd = turn.now + WINDOW_MS
    const after = turn.after.filter((row) => +row.startAt! <= windowEnd || made.has(bareRow(row)))
    return { ...turn, after }
  })

const savesOf = (turns: readonly Turn[]): Turn[] =>
  turns.filter(({ saved, answer }) => saved && answer === 'data')

afterEach(() => {
  vi.useRealTimers()
})

describe('saves of a whole series in seeded walks', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => FIRST_SEED + index))(
    'opens no upcoming session it keeps, and rebuilds the same ones (seed %i)',
    async (seed) => {
      const kept = await sharingWalk(seed, {})
      expect(savesOf(kept).length).toBeGreaterThan(0)
      expect(savesOf(kept).flatMap(openedBy)).toEqual([])

      const shared = await sharingWalk(seed, { upcomingSharing: 'share' })
      expect(bareWalk(shared)).toEqual(bareWalk(withinWindow(kept, shared)))
    },
    WALK_TIMEOUT_MS,
  )

  it(
    'opens sessions in the same walks when they are shared too',
    async () => {
      const opened: string[] = []
      for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS_SHARED; seed += 1) {
        const shared = await sharingWalk(seed, { upcomingSharing: 'share' })
        opened.push(...savesOf(shared).flatMap(openedBy))
      }
      expect(opened).not.toEqual([])
    },
    WALK_TIMEOUT_MS,
  )
})
