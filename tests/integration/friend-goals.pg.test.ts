import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The one cross-user goal read (cybond-specs#39 slice 5) against a real
// Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests").
// The friendship check is bound into the goals query's WHERE, so each case
// here is one the SQL itself answers: only the session (auth()) is mocked.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))

import { randomUUID } from 'node:crypto'
import { and, eq, or, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, friendships, goals, measureEntries, users } from '@/db/schema'
import { writeNewGoal } from '@/server/goal-writes'
import { getFriendGoalPreview, getFriendGoalProgress } from '@/server/queries/friend-goals'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '1a000000-0000-4000-8000-00000000001a'
const FRIEND = '1b000000-0000-4000-8000-00000000001b'
const STRANGER = '1c000000-0000-4000-8000-00000000001c'
const REQUESTER = '1d000000-0000-4000-8000-00000000001d'
const REMOVED = '1e000000-0000-4000-8000-00000000001e'
const BLOCKED = '1f000000-0000-4000-8000-00000000001f'
/** Not friends of OWNER, but accepted friends of PRIVATE_ONLY: as requester, as addressee. */
const OUTSIDER_REQUESTER = '3a000000-0000-4000-8000-00000000003a'
const OUTSIDER_ADDRESSEE = '3b000000-0000-4000-8000-00000000003b'
/** Accepted friends of FRIEND whose only goal is private, or archived. */
const PRIVATE_ONLY = '2a000000-0000-4000-8000-00000000002a'
const ARCHIVED_ONLY = '2b000000-0000-4000-8000-00000000002b'
/** An accepted friend of FRIEND whose milestone's done_event_id names STRANGER's event. */
const FOREIGN_DONE = '2c000000-0000-4000-8000-00000000002c'
const DAY_MS = 86_400_000
const ISO_DATE_LENGTH = 10
const STARTED_DAYS_AGO = 28
const RACE_IN_DAYS = 60
const EACH_RUN_KM = 8

const SHARED = 'Run every week'
const RACE = 'Finish the half marathon'
const PRIVATE = 'Private plan'
const ARCHIVED = 'Old shared goal'
const FOREIGN_RACE = 'Race on borrowed proof'
const VISIBILITIES = ['public', 'friends', 'busy', 'private'] as const
let raceEventId = ''

/** One reference instant for the file, so seed and expectation never straddle 00:00 UTC. */
const REFERENCE_NOW = Date.now()

function dateIn(days: number): string {
  return new Date(REFERENCE_NOW + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

function signedInAs(userId: string | null): void {
  vi.mocked(auth).mockResolvedValue((userId === null ? null : { user: { id: userId } }) as never)
}

interface GoalSeed {
  readonly title: string
  readonly shareLevel: 'private' | 'progress'
  readonly archived?: boolean
  readonly milestone?: boolean
}

/**
 * A goal through the app's own create batch: one distance measure, an
 * "each run at least 8 km" target, two runs over it (so it reads Maintained,
 * 100%), then the share level and archive state set on the row.
 */
async function seedGoal(userId: string, seed: GoalSeed): Promise<string> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId,
    goalId,
    title: seed.title,
    startedOn: dateIn(-STARTED_DAYS_AGO),
    ...(seed.milestone === true ? { kind: 'milestone', targetDate: dateIn(RACE_IN_DAYS) } : {}),
    measures: [{ id: measureId, name: `${seed.title} km`, dimension: 'distance', freeUnit: null }],
    targets: [
      {
        measureId,
        label: 'Each run',
        kind: 'above',
        window: 'entry',
        aggregation: 'latest',
        comparator: null,
        value: EACH_RUN_KM,
        valueHi: null,
        baseline: null,
        startsOn: null,
        dueOn: null,
      },
    ],
    now: new Date(REFERENCE_NOW),
  })
  await db.insert(measureEntries).values(
    [-3, -1].map((days) => ({
      userId,
      measureId,
      value: EACH_RUN_KM + 1,
      localDate: dateIn(days),
      occurredAt: new Date(`${dateIn(days)}T12:00:00Z`),
      source: 'manual' as const,
      note: 'felt heavy',
    })),
  )
  await db
    .update(goals)
    .set({ shareLevel: seed.shareLevel, archivedAt: seed.archived === true ? new Date() : null })
    .where(eq(goals.id, goalId))
  return goalId
}

async function befriend(a: string, b: string, status: 'pending' | 'accepted'): Promise<void> {
  await db.insert(friendships).values({ requesterId: a, addresseeId: b, status })
}

async function unfriend(a: string, b: string): Promise<void> {
  await db
    .delete(friendships)
    .where(
      or(
        and(eq(friendships.requesterId, a), eq(friendships.addresseeId, b)),
        and(eq(friendships.requesterId, b), eq(friendships.addresseeId, a)),
      ),
    )
}

/** What a friend sees of OWNER: the shared goal and the achieved race. */
const FRIEND_VIEW = [
  { title: SHARED, status: 'Maintained', progressPercent: 100, targetDate: null },
  { title: RACE, status: 'Achieved', progressPercent: 100, targetDate: dateIn(RACE_IN_DAYS) },
]

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [
      OWNER,
      FRIEND,
      STRANGER,
      REQUESTER,
      REMOVED,
      BLOCKED,
      PRIVATE_ONLY,
      ARCHIVED_ONLY,
      FOREIGN_DONE,
      OUTSIDER_REQUESTER,
      OUTSIDER_ADDRESSEE,
    ].map((id, index) => ({
      id,
      email: `pg-friend-goals-${index}@example.test`,
      name: `User ${index}`,
      username: `pg_fg_${index}`,
    })),
  )
  await seedGoal(OWNER, { title: SHARED, shareLevel: 'progress' })
  const raceId = await seedGoal(OWNER, { title: RACE, shareLevel: 'progress', milestone: true })
  await seedGoal(OWNER, { title: PRIVATE, shareLevel: 'private' })
  await seedGoal(OWNER, { title: ARCHIVED, shareLevel: 'progress', archived: true })
  // The race was run: its completed done event achieves the milestone.
  const [race] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Half marathon',
      startAt: new Date(REFERENCE_NOW - DAY_MS),
      endAt: new Date(REFERENCE_NOW - DAY_MS / 2),
      status: 'completed',
    })
    .returning({ id: events.id })
  await db.update(goals).set({ doneEventId: race!.id }).where(eq(goals.id, raceId))
  raceEventId = race!.id

  // done_event_id is a plain FK to events, not user-scoped: point a milestone
  // at someone else's completed event. The done-bit read binds the event to
  // the goal's owner, so this one must read as having no done event.
  const foreignRaceId = await seedGoal(FOREIGN_DONE, {
    title: FOREIGN_RACE,
    shareLevel: 'progress',
    milestone: true,
  })
  const [borrowed] = await db
    .insert(events)
    .values({
      userId: STRANGER,
      title: 'Someone else’s race',
      startAt: new Date(REFERENCE_NOW - DAY_MS),
      endAt: new Date(REFERENCE_NOW - DAY_MS / 2),
      status: 'completed',
    })
    .returning({ id: events.id })
  await db.update(goals).set({ doneEventId: borrowed!.id }).where(eq(goals.id, foreignRaceId))
  await befriend(FRIEND, FOREIGN_DONE, 'accepted')

  await seedGoal(PRIVATE_ONLY, { title: PRIVATE, shareLevel: 'private' })
  await seedGoal(ARCHIVED_ONLY, { title: ARCHIVED, shareLevel: 'progress', archived: true })

  // The friend sent the request: the check holds in either direction.
  await befriend(FRIEND, OWNER, 'accepted')
  await befriend(OWNER, PRIVATE_ONLY, 'accepted')
  await befriend(ARCHIVED_ONLY, OWNER, 'accepted')
  await befriend(PRIVATE_ONLY, FRIEND, 'accepted')
  await befriend(FRIEND, ARCHIVED_ONLY, 'accepted')
  await befriend(REQUESTER, OWNER, 'pending')
  await befriend(OUTSIDER_REQUESTER, PRIVATE_ONLY, 'accepted')
  await befriend(PRIVATE_ONLY, OUTSIDER_ADDRESSEE, 'accepted')
  await befriend(OWNER, REMOVED, 'accepted')
  // The model has no block yet; a row in any status but accepted must read as no friendship.
  await db.execute(
    sql`insert into friendships (requester_id, addressee_id, status) values (${OWNER}, ${BLOCKED}, 'blocked')`,
  )
})

beforeEach(() => {
  signedInAs(FRIEND)
})

describe('getFriendGoalProgress on Postgres', () => {
  it("gives an accepted friend exactly the four fields of the owner's shared, active goals", async () => {
    const shared = await getFriendGoalProgress(OWNER)
    expect(shared).toEqual(FRIEND_VIEW)
    for (const goal of shared) {
      expect(Object.keys(goal)).toEqual(['title', 'status', 'progressPercent', 'targetDate'])
    }
  })

  it('holds when the owner sent the request too', async () => {
    signedInAs(PRIVATE_ONLY)
    expect(await getFriendGoalProgress(OWNER)).toEqual(FRIEND_VIEW)
  })

  it.each([
    ['a non-friend', STRANGER],
    ['a pending request', REQUESTER],
    ['a row in a status other than accepted (blocked)', BLOCKED],
  ])('returns nothing to %s', async (_name, viewer) => {
    signedInAs(viewer)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
  })

  it.each([
    ['requester', OUTSIDER_REQUESTER],
    ['addressee', OUTSIDER_ADDRESSEE],
  ])(
    'returns nothing to a viewer who is the %s of an accepted friendship with someone else',
    async (_side, viewer) => {
      signedInAs(viewer)
      expect(await getFriendGoalProgress(OWNER)).toEqual([])
    },
  )

  it('returns nothing on the next request once the friendship is removed', async () => {
    signedInAs(REMOVED)
    expect(await getFriendGoalProgress(OWNER)).toEqual(FRIEND_VIEW)
    await unfriend(OWNER, REMOVED)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
  })

  it('returns nothing for a private goal', async () => {
    expect(await getFriendGoalProgress(PRIVATE_ONLY)).toEqual([])
  })

  it('returns nothing for an archived goal, even one shared as progress', async () => {
    expect(await getFriendGoalProgress(ARCHIVED_ONLY)).toEqual([])
  })

  it('returns nothing to a signed-out visitor or to the owner on their own profile', async () => {
    signedInAs(null)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
    signedInAs(OWNER)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
  })
})

describe('the milestone done-bit (the one read of events)', () => {
  it.each(VISIBILITIES)(
    'a completed done event of %s visibility yields only the word Achieved',
    async (visibility) => {
      await db.update(events).set({ visibility }).where(eq(events.id, raceEventId))
      try {
        const shared = await getFriendGoalProgress(OWNER)
        expect(shared).toEqual(FRIEND_VIEW)
        expect(JSON.stringify(shared)).not.toMatch(/Half marathon|visibility|startAt|eventId/)
        expect(JSON.stringify(shared)).not.toContain(raceEventId)
      } finally {
        await db.update(events).set({ visibility: 'private' }).where(eq(events.id, raceEventId))
      }
    },
  )

  it("never reads another user's event as the done event: no Achieved from borrowed proof", async () => {
    expect(await getFriendGoalProgress(FOREIGN_DONE)).toEqual([
      // As with no done event: its only target is a maintain one, so not achieved.
      {
        title: FOREIGN_RACE,
        status: 'Maintained',
        progressPercent: 100,
        targetDate: dateIn(RACE_IN_DAYS),
      },
    ])
  })
})

describe('getFriendGoalPreview on Postgres', () => {
  it('shows the owner their own shared goals as a friend sees them', async () => {
    signedInAs(OWNER)
    expect(await getFriendGoalPreview()).toEqual(FRIEND_VIEW)
  })
})
