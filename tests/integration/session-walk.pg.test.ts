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
import { SESSION_MODE } from '@/lib/chat/modes/session'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { WALK_REFUSALS } from '@/lib/chat/session-walk'
import { MAX_ITEMS_PER_ROUTE, type SessionPlan } from '@/lib/schemas/session-plan'
import { getLatestConversation } from '@/server/actions/conversations'
import { globalSearch } from '@/server/actions/search'
import { saveWalkCheckIn, startSessionWalk } from '@/server/actions/session-walk'
import { readReplayHistory } from '@/server/queries/chat-turns'
import { listConversationTitles } from '@/server/queries/conversations'
import { readSessionWalk, readWalkOfChat, sessionLinkOf } from '@/server/session-walk'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '6a000000-0000-4000-8000-00000000006a'
const OTHER = '6b000000-0000-4000-8000-00000000006b'
const SECOND_MS = 1_000
const MINUTE_MS = 60_000
const CREDITS = 100
const TURNS_PER_ITEM = 4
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

/** Opens the walk the button would, for the signed-in person. */
async function walkOf(eventId: string): Promise<string> {
  const started = await startSessionWalk(eventId)
  if ('error' in started) throw new Error(started.error)
  return started.data.id
}

/** One turn: the person's words and Cy's reply, a second apart. */
async function exchange(conversationId: string, said: string, at: Date): Promise<void> {
  await db.insert(messages).values([
    { conversationId, role: 'user', content: said, createdAt: at },
    {
      conversationId,
      role: 'assistant',
      content: `Noted: ${said}`,
      createdAt: new Date(at.getTime() + SECOND_MS),
    },
  ])
}

const chatRow = async (id: string): Promise<typeof conversations.$inferSelect> =>
  (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!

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
    const id = await walkOf(eventId)

    const [chat] = await db
      .select({ type: conversations.type, sessionEventId: sessionLinkOf(id) })
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.userId, OWNER)))
    expect(chat).toEqual({ type: 'check_in', sessionEventId: eventId })
    // Opened and never used: not in the list of chats.
    expect(await listConversationTitles(OWNER)).toEqual([])

    expect(await savedFor(eventId)).toEqual([])
    expect(await readWalkOfChat(OWNER, id)).toEqual({ eventId, checkedIn: false })
    expect(await saveCard(await cardFor(eventId))).toHaveProperty('data')
    // What the chat says after a reload, when its card is gone.
    expect(await readWalkOfChat(OWNER, id)).toEqual({ eventId, checkedIn: true })
    expect(await readWalkOfChat(OTHER, id)).toBeNull()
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
    expect(await readWalkOfChat(OWNER, chat!.id)).toBeNull()
  })

  it("never opens, reads or saves someone else's session", async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    signedIn.id = OTHER
    expect(await readSessionWalk(OTHER, eventId)).toBeNull()
    expect(await startSessionWalk(eventId)).toEqual({ error: WALK_REFUSALS.gone })
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
    expect(await savedFor(eventId)).toEqual([])
    expect(await db.$count(conversations)).toBe(0)
  })

  it('refuses a second save from an old card and keeps the first', async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    await saveCard(card)
    const first = await savedFor(eventId)
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.checkedIn, refused: 'changed' })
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
    expect(await saveCard(card)).toEqual({
      error: expect.stringMatching(said),
      refused: 'changed',
    })
    expect(await savedFor(eventId)).toEqual([])
  })

  it('saves nothing for a session deleted since', async () => {
    const eventId = await seedSession(OWNER)
    const card = await cardFor(eventId)
    await db.delete(events).where(eq(events.id, eventId))
    expect(await saveCard(card)).toEqual({ error: WALK_REFUSALS.gone, refused: 'gone' })
  })
})

describe('a long walk-through on Postgres', () => {
  it('still replays the first item at the end of the largest plan', async () => {
    const id = await walkOf(await seedSession(OWNER))
    const from = Date.now()
    const turns = Array.from({ length: MAX_ITEMS_PER_ROUTE * TURNS_PER_ITEM }, (_, turn) => ({
      said: `item ${Math.floor(turn / TURNS_PER_ITEM) + 1}, turn ${turn}`,
      at: new Date(from + (turn + 1) * MINUTE_MS),
    }))
    for (const { said, at } of turns) await exchange(id, said, at)
    // The turn that builds the card: its words are stored before the read.
    await db.insert(messages).values({
      conversationId: id,
      role: 'user',
      content: "that's everything",
      createdAt: new Date(from + (turns.length + 1) * MINUTE_MS),
    })

    const replayed = await readReplayHistory(id, SESSION_MODE.historyWindow)
    expect(replayed[0]).toMatchObject({ role: 'user', content: 'item 1, turn 0' })
    expect(replayed).toHaveLength(turns.length * 2 + 1)
    expect(replayed.map(({ role }) => role)).not.toContain(SESSION_LINK_ROLE)
  })

  it('spends no row of the window on the marker', async () => {
    const id = await walkOf(await seedSession(OWNER))
    const from = Date.now()
    await exchange(id, 'one', new Date(from + MINUTE_MS))
    await exchange(id, 'two', new Date(from + 2 * MINUTE_MS))
    // Four rows of talk in a window of four: a counted marker would cut one.
    const replayed = await readReplayHistory(id, { rows: 4, block: 1 })
    expect(replayed.map(({ content }) => content)).toEqual([
      'one',
      'Noted: one',
      'two',
      'Noted: two',
    ])
  })
})

describe('which walk-through a second tap opens, on Postgres', () => {
  it('goes back to the one the person wrote in and changes nothing in it', async () => {
    const eventId = await seedSession(OWNER)
    const id = await walkOf(eventId)
    await exchange(id, 'did 3 of 8', new Date())
    const before = await chatRow(id)
    expect(await walkOf(eventId)).toBe(id)
    expect(await chatRow(id)).toEqual(before)
    expect(await db.$count(conversations)).toBe(1)
    expect(await db.$count(messages)).toBe(3)
  })

  it('opens an unused one again with a full term and the title of today', async () => {
    const eventId = await seedSession(OWNER)
    const id = await walkOf(eventId)
    const soon = new Date(Date.now() + MINUTE_MS)
    await db
      .update(conversations)
      .set({ expiresAt: soon, model: 'opus' })
      .where(eq(conversations.id, id))
    await db.update(events).set({ title: 'Legs' }).where(eq(events.id, eventId))

    expect(await walkOf(eventId)).toBe(id)
    const row = await chatRow(id)
    expect(row).toMatchObject({ title: 'Walk-through: Legs', model: 'sonnet' })
    expect(row.expiresAt!.getTime()).toBeGreaterThan(soon.getTime())
    expect(await db.$count(conversations)).toBe(1)
    expect(await db.$count(messages)).toBe(1)
  })

  it('prefers the one with messages to a newer unused one', async () => {
    const eventId = await seedSession(OWNER)
    const used = await walkOf(eventId)
    await exchange(used, 'did 3 of 8', new Date())
    const [unused] = await db
      .insert(conversations)
      .values({ userId: OWNER, type: 'check_in', updatedAt: new Date(Date.now() + MINUTE_MS) })
      .returning({ id: conversations.id })
    await db
      .insert(messages)
      .values({ conversationId: unused!.id, role: SESSION_LINK_ROLE, content: eventId })
    expect(await walkOf(eventId)).toBe(used)
  })

  it.each([
    ['expired', { expiresAt: new Date(Date.now() - MINUTE_MS) }],
    ['deleted', { deletedAt: new Date() }],
    ["someone else's", { userId: OTHER }],
  ])('never opens one that is %s', async (_, change) => {
    const eventId = await seedSession(OWNER)
    const id = await walkOf(eventId)
    await exchange(id, 'did 3 of 8', new Date())
    await db.update(conversations).set(change).where(eq(conversations.id, id))
    expect(await walkOf(eventId)).not.toBe(id)
  })

  it('gives each session its own', async () => {
    const [first, second] = [await seedSession(OWNER), await seedSession(OWNER)]
    const [one, two] = [await walkOf(first), await walkOf(second)]
    expect(one).not.toBe(two)
    expect(await walkOf(first)).toBe(one)
  })
})

describe('where a walk-through shows up, on Postgres', () => {
  it('is never the chat the popup opens, used or not', async () => {
    const [chat] = await db
      .insert(conversations)
      .values({ userId: OWNER, updatedAt: new Date(Date.now() - MINUTE_MS) })
      .returning({ id: conversations.id })
    const id = await walkOf(await seedSession(OWNER))
    expect((await getLatestConversation())?.id).toBe(chat!.id)
    await exchange(id, 'did 3 of 8', new Date())
    expect((await getLatestConversation())?.id).toBe(chat!.id)
    // Used, it is in the list of chats, where the person finds it again.
    expect(await listConversationTitles(OWNER)).toEqual([expect.objectContaining({ id })])

    await db.delete(conversations).where(eq(conversations.id, chat!.id))
    expect(await getLatestConversation()).toBeNull()
  })

  it('is found by search once used, as a reflection chat is', async () => {
    const id = await walkOf(await seedSession(OWNER))
    const [reflection] = await db
      .insert(conversations)
      .values({ userId: OWNER, type: 'check_in', title: 'Walk home, thinking' })
      .returning({ id: conversations.id })
    const found = async (): Promise<string[]> => {
      const result = await globalSearch({ query: 'walk' })
      if ('error' in result) throw new Error(JSON.stringify(result.error))
      return result.data.reflections.map((row) => row.id).sort()
    }
    // Opened and never used: left out too (#1167).
    expect(await found()).toEqual([])
    await exchange(reflection!.id, 'a long walk', new Date())
    expect(await found()).toEqual([reflection!.id])
    await exchange(id, 'did 3 of 8', new Date())
    expect(await found()).toEqual([id, reflection!.id].sort())
  })
})
