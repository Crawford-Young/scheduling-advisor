import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "Walk me through it" (cybond-specs#5) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): the chat's
// tie to its session, whose session it may read, and the save the card makes.
// The person's words reach the tool as the model would send them; no model
// runs. The whole way from a due reminder is in tests/e2e/signed-in/session-walk.spec.ts.

const signedIn = vi.hoisted(() => ({ id: '' }))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: signedIn.id } }) }))
vi.mock('@/lib/rate-limit-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit-guard')>()),
  checkRateLimit: async () => 'ok',
}))
vi.mock('@/lib/reminder-activity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reminder-activity')>()),
  noteReminderActivity: async () => undefined,
}))

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, conversations, events, messages, tokenLedger, users } from '@/db/schema'
import { buildCheckInProposal, type CheckInProposal } from '@/lib/chat/check-in-proposal'
import { WALK_REFUSALS } from '@/lib/chat/session-walk'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { saveWalkCheckIn, startSessionWalk } from '@/server/actions/session-walk'
import { listConversationTitles } from '@/server/queries/conversations'
import { readSessionWalk, sessionLinkOf } from '@/server/session-walk'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '6a000000-0000-4000-8000-00000000006a'
const OTHER = '6b000000-0000-4000-8000-00000000006b'
const MINUTE_MS = 60_000
const CREDITS = 100
const START = new Date('2026-12-07T17:00:00.000Z')

const plan = (setCount: number): SessionPlan => ({
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'squat',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: setCount, repsMin: 8, repsMax: 8, restSec: 90 },
          cues: [],
        },
        { id: 'jog', name: 'Easy jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
      ],
    },
  ],
})

const details = (setCount = 3): NonNullable<typeof events.$inferInsert.details> => [
  { id: 'plan', kind: 'exercise', plan: plan(setCount), shared: false },
]

async function seedSession(userId: string): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: 'Strength',
      startAt: START,
      endAt: new Date(START.getTime() + 45 * MINUTE_MS),
      details: details(),
    })
    .returning({ id: events.id })
  return row!.id
}

/** What the card shows for "did 3 of 8, last one hard, skipped the jog". */
async function cardFor(eventId: string): Promise<CheckInProposal> {
  const proposal = buildCheckInProposal(await readSessionWalk(OWNER, eventId), {
    items: [
      { item: 'i1', status: 'partial', values: [8, 8, 3], note: 'last one hard' },
      { item: 'i2', status: 'skipped' },
    ],
  })
  if ('error' in proposal) throw new Error(proposal.error)
  return proposal
}

function saveCard(card: CheckInProposal): ReturnType<typeof saveWalkCheckIn> {
  const { eventId, startAt, planVersion, routeId, results } = card
  return saveWalkCheckIn({ eventId, startAt, planVersion, routeId, results })
}

const savedFor = (eventId: string): Promise<(typeof checkIns.$inferSelect)[]> =>
  db.select().from(checkIns).where(eq(checkIns.eventId, eventId))

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'walk-owner@example.test' },
    { id: OTHER, email: 'walk-other@example.test' },
  ])
  await db.insert(tokenLedger).values([
    { userId: OWNER, type: 'monthly_grant', amount: CREDITS },
    { userId: OTHER, type: 'monthly_grant', amount: CREDITS },
  ])
  signedIn.id = OWNER
})

describe('a walk-through on Postgres', () => {
  it('ties the chat to the session, and the card saves the check-in the page would', async () => {
    const eventId = await seedSession(OWNER)
    const started = await startSessionWalk(eventId)
    if ('error' in started) throw new Error(started.error)

    const [chat] = await db
      .select({ type: conversations.type, sessionEventId: sessionLinkOf(started.data.id) })
      .from(conversations)
      .where(and(eq(conversations.id, started.data.id), eq(conversations.userId, OWNER)))
    expect(chat).toEqual({ type: 'check_in', sessionEventId: eventId })
    // Opened and never used: not in the list of chats.
    expect(await listConversationTitles(OWNER)).toEqual([])

    expect(await savedFor(eventId)).toEqual([])
    expect(await saveCard(await cardFor(eventId))).toHaveProperty('data')
    expect(await savedFor(eventId)).toEqual([
      expect.objectContaining({
        userId: OWNER,
        eventId,
        routeId: 'main',
        occurredAt: START,
        results: [
          {
            itemId: 'squat',
            status: 'partial',
            actual: { kind: 'sets', reps: [8, 8, 3] },
            note: 'last one hard',
          },
          { itemId: 'jog', status: 'skipped' },
        ],
      }),
    ])
  })

  it('ties an ordinary chat to nothing', async () => {
    const [chat] = await db
      .insert(conversations)
      .values({ userId: OWNER })
      .returning({ id: conversations.id })
    await db.insert(messages).values({ conversationId: chat!.id, role: 'user', content: 'Hi' })
    const [row] = await db
      .select({ sessionEventId: sessionLinkOf(chat!.id) })
      .from(conversations)
      .where(eq(conversations.id, chat!.id))
    expect(row).toEqual({ sessionEventId: null })
  })

  it("never opens, reads or saves someone else's session", async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    signedIn.id = OTHER
    expect(await readSessionWalk(OTHER, eventId)).toBeNull()
    expect(await startSessionWalk(eventId)).toEqual({ error: WALK_REFUSALS.gone })
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.gone })
    expect(await savedFor(eventId)).toEqual([])
    expect(await db.$count(conversations)).toBe(0)
  })

  it('refuses a second save from an old card and keeps the first', async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    await saveCard(card)
    const first = await savedFor(eventId)
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.checkedIn })
    expect(await savedFor(eventId)).toEqual(first)
    expect(await startSessionWalk(eventId)).toEqual({ error: WALK_REFUSALS.checkedIn })
  })

  it.each([
    ['moved', { startAt: new Date(START.getTime() + 30 * MINUTE_MS) }, /has moved/],
    ['on an edited plan', { details: details(4) }, /plan has changed/],
  ])('saves nothing for a session since %s', async (_, change, said) => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    await db.update(events).set(change).where(eq(events.id, eventId))
    expect(await saveCard(card)).toEqual({ error: expect.stringMatching(said) })
    expect(await savedFor(eventId)).toEqual([])
  })

  it('saves nothing for a session deleted since', async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    await db.delete(events).where(eq(events.id, eventId))
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.gone })
  })
})
