import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Cards of a chat confirmed from the phone app, on a real Postgres
// (docs/agents/api-v1.md), from the Authorization header to the rows: what each
// kind saves and records in the chat, the same request sent again, and rows of
// another person. Redis alone is a stand-in. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/redis', async (importOriginal) => {
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    ...(await importOriginal<typeof import('@/lib/redis')>()),
    ratelimit: open,
    apiIpRatelimit: open,
    apiBearerRatelimit: open,
    apiReadRatelimit: open,
    apiWriteRatelimit: open,
  }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: async () => ({ status: 'held', release: async () => undefined }),
  getChatTurnInFlight: async () => null,
}))

import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { POST } from '@/app/api/v1/chats/[chatId]/cards/confirm/route'
import { db } from '@/db'
import {
  calendarPrefs,
  conversations,
  events,
  eventSeries,
  measureEntries,
  measures,
  messages,
  users,
} from '@/db/schema'
import { API_RESOURCE } from '@/server/oauth/config'
import { confirmChatCardsResponseSchema, type ApiCardOutcome } from '@/lib/api-v1/contract'
import { denyLine } from '@/lib/chat/card-signal'
import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { localDateKey } from '@/lib/check-in-prompt'
import { cardsFromTool, type NewChatCard } from '@/server/api-v1/chat-cards'
import { withOverlapNote } from '@/server/api-v1/chat-overlaps'
import { eventVersion, readChatTarget } from '@/server/chat-action-writes'
import { resetDatabase } from '../e2e/support/database'
import { seedTokenClients, tokenFor } from './support/app-token'

const OWNER = '6c100000-0000-4000-8000-0000000006c1'
const OTHER = '6c200000-0000-4000-8000-0000000006c2'
const ZONE = 'Europe/Paris'
const START = '2031-03-24T08:00:00.000Z'
const END = '2031-03-24T09:00:00.000Z'
const MS_PER_WEEK = 604_800_000
const OK = 200
const NOT_FOUND = 404
const EVENT = { title: 'Row', date: '2031-03-24', start: '09:00', end: '10:00' }

let token = ''
let chatId = ''

interface SentCard {
  readonly id: string
  readonly kind: string
  readonly proposal: Record<string, unknown>
}

/** The card of a tool's output, as the app sends it back. */
function sent(toolName: string, output: unknown): SentCard {
  const clock = { now: new Date(), use24h: true }
  const [card] = cardsFromTool({ toolName, output, timeZone: ZONE, clock }) as [NewChatCard]
  if (card.kind === 'other') throw new Error('nothing to send back')
  const proposal = JSON.parse(JSON.stringify(card.proposal)) as Record<string, unknown>
  return { id: randomUUID(), kind: card.kind, proposal }
}

function post(cards: readonly SentCard[], chat = chatId): Promise<Response> {
  const req = new Request(`${API_RESOURCE}/chats/${chat}/cards/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cards }),
  })
  return POST(req, { params: Promise.resolve({ chatId: chat }) })
}

async function confirm(...cards: readonly SentCard[]): Promise<readonly ApiCardOutcome[]> {
  const res = await post(cards)
  expect(res.status).toBe(OK)
  const { results } = confirmChatCardsResponseSchema.parse(await res.json())
  expect(results.map(({ id }) => id)).toEqual(cards.map(({ id }) => id))
  return results.map(({ outcome }) => outcome)
}

async function lines(chat = chatId): Promise<readonly string[]> {
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(eq(messages.conversationId, chat))
    .orderBy(asc(messages.createdAt))
  return rows.map(({ content }) => String(content))
}

/** Sends it, sends it again, then once more as if the line had never been stored. */
async function confirmThrice(card: SentCard, line: string): Promise<void> {
  expect(await confirm(card)).toEqual(['done'])
  expect(await lines()).toEqual([line])
  expect(await confirm(card)).toEqual(['done'])
  expect(await lines()).toEqual([line])
  await db.delete(messages)
  expect(await confirm(card)).toEqual(['done'])
  expect(await lines()).toEqual([line])
}

async function newEvent(userId: string, fixed = false): Promise<string> {
  const id = randomUUID()
  const [startAt, endAt] = [new Date(START), new Date(END)]
  await db.insert(events).values({ id, userId, title: 'Row', startAt, endAt, fixed })
  return id
}

async function versionOf(userId: string, id: string): Promise<string> {
  return eventVersion((await readChatTarget(userId, id))!)
}

async function eventCard(
  operation: 'update' | 'delete',
  entityId: string,
  changes: object = { startAt: END, endAt: '2031-03-24T10:00:00.000Z' },
  owner = OWNER,
): Promise<SentCard> {
  const version = await versionOf(owner, entityId)
  return sent('proposeAction', {
    operation,
    entityType: 'event',
    entityId,
    version,
    ...(operation === 'update' && { changes }),
    action: operation === 'update' ? 'Move Row' : 'Delete Row',
    date: '2031-03-24',
    time: '10:00–11:00',
    detail: 'Was 2031-03-24 09:00–10:00',
  })
}

async function newMeasure(userId: string): Promise<string> {
  const id = randomUUID()
  await db.insert(measures).values({ id, userId, name: 'Body weight', dimension: 'mass' })
  return id
}

function entryCard(measureId: string): SentCard {
  const date = localDateKey(new Date(), ZONE)
  return sent('proposeMeasureEntry', {
    measureId,
    measureName: 'Body weight',
    amount: '80.5 kg',
    value: 80.5,
    unit: 'kg',
    date,
  })
}

beforeAll(async () => {
  await resetDatabase()
  await seedTokenClients()
})

beforeEach(async () => {
  await db.delete(users)
  await db.insert(users).values(
    [OWNER, OTHER].map((id, index) => ({
      id,
      email: `cards-${index}@example.com`,
      timezone: ZONE,
    })),
  )
  ;({ token } = await tokenFor(OWNER))
  chatId = randomUUID()
  await db.insert(conversations).values({ id: chatId, userId: OWNER })
})

describe('an event to add', () => {
  it('is one event and one line however often it is sent', async () => {
    const card = sent('proposeEvent', EVENT)
    await confirmThrice(card, '[CONFIRMED] Row — 2031-03-24 09:00–10:00')
    const rows = await db.select().from(events)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: card.id, userId: OWNER, startAt: new Date(START) })
  })

  it('that repeats is one series, even when it was edited since', async () => {
    // Occurrences are made for the weeks ahead alone.
    const date = localDateKey(new Date(Date.now() + MS_PER_WEEK), ZONE)
    const repeats = { ...EVENT, date, recurrence: 'daily', recurrenceCount: 3 }
    const card = sent('proposeEvent', repeats)
    expect(await confirm(card)).toEqual(['done'])
    const made = await db.select({ id: events.id }).from(events)
    expect(made).toHaveLength(3)
    await db.update(eventSeries).set({ title: 'Row far' })
    await db.delete(messages)
    expect(await confirm(card)).toEqual(['done'])
    expect(await db.select({ id: eventSeries.id }).from(eventSeries)).toEqual([{ id: card.id }])
    expect(await db.select({ id: events.id }).from(events)).toHaveLength(3)
    expect(await lines()).toEqual([`[CONFIRMED] Row — ${date} 09:00–10:00 (recurring)`])
  })

  it('under the id of a row of someone else is failed, and leaves that row as it is', async () => {
    const id = await newEvent(OTHER)
    const single = { ...sent('proposeEvent', { ...EVENT, title: 'Mine' }), id }
    expect(await confirm(single)).toEqual(['failed'])
    const theirs = randomUUID()
    await db.insert(eventSeries).values({
      id: theirs,
      userId: OTHER,
      title: 'Theirs',
      freq: 'daily',
      startMinutes: 540,
      durationMin: 60,
      timeZone: ZONE,
    })
    const repeats = { ...EVENT, recurrence: 'daily', recurrenceCount: 2 }
    expect(await confirm({ ...sent('proposeEvent', repeats), id: theirs })).toEqual(['failed'])
    expect(await db.select({ title: events.title }).from(events)).toEqual([{ title: 'Row' }])
    expect(await db.select({ title: eventSeries.title }).from(eventSeries)).toEqual([
      { title: 'Theirs' },
    ])
    expect(await lines()).toEqual([])
  })
})

describe('a change to an event', () => {
  it('is made once and recorded once however often it is sent', async () => {
    const id = await newEvent(OWNER)
    const card = await eventCard('update', id)
    const line = '[CONFIRMED] Move Row · 2031-03-24 · 10:00–11:00 · Was 2031-03-24 09:00–10:00'
    await confirmThrice(card, line)
    expect((await readChatTarget(OWNER, id))?.startAt).toEqual(new Date(END))
  })

  it('is refused when the event changed otherwise, or is fixed', async () => {
    const id = await newEvent(OWNER)
    const card = await eventCard('update', id)
    await db.update(events).set({ title: 'Row far' }).where(eq(events.id, id))
    expect(await confirm(card)).toEqual(['changed'])
    const fixed = await eventCard('update', await newEvent(OWNER, true))
    expect(await confirm(fixed)).toEqual(['fixed'])
    expect((await readChatTarget(OWNER, id))?.startAt).toEqual(new Date(START))
    expect(await lines()).toEqual([])
  })

  it('deletes once, and says a gone event is missing', async () => {
    const card = await eventCard('delete', await newEvent(OWNER))
    expect(await confirm(card)).toEqual(['done'])
    expect(await confirm(card)).toEqual(['done'])
    expect(await db.select().from(events)).toEqual([])
    expect(await lines()).toHaveLength(1)
    await db.delete(messages)
    expect(await confirm(card)).toEqual(['missing'])
    expect(await lines()).toEqual([])
  })

  it('answers several each on its own, in the order asked', async () => {
    const [first, second, gone] = [
      await newEvent(OWNER),
      await newEvent(OWNER),
      await newEvent(OWNER),
    ]
    const cards = [
      await eventCard('update', first, { title: 'Row far' }),
      await eventCard('delete', gone),
      await eventCard('delete', second),
    ]
    await db.delete(events).where(eq(events.id, gone))
    expect(await confirm(...cards)).toEqual(['done', 'missing', 'done'])
    expect(await db.select({ title: events.title }).from(events)).toEqual([{ title: 'Row far' }])
    expect(await lines()).toHaveLength(2)
    expect(await confirm(...cards)).toEqual(['done', 'missing', 'done'])
    expect(await lines()).toHaveLength(2)
  })

  it('of someone else is missing, like one that never was', async () => {
    const theirs = await newEvent(OTHER)
    const card = await eventCard('update', theirs, undefined, OTHER)
    const removal = await eventCard('delete', theirs, undefined, OTHER)
    const never = { ...card, proposal: { ...card.proposal, entityId: randomUUID() } }
    expect(await confirm(card)).toEqual(['missing'])
    expect(await confirm(removal)).toEqual(['missing'])
    expect(await confirm({ ...never, id: randomUUID() })).toEqual(['missing'])
    expect((await readChatTarget(OTHER, theirs))?.startAt).toEqual(new Date(START))
    expect(await lines()).toEqual([])
  })
})

describe('a habit', () => {
  it('is one habit and one line however often it is sent', async () => {
    const built = buildHabitProposal(
      {
        title: 'Swim',
        date: '2031-03-24',
        weeks: 4,
        sessions: [{ day: 'Mon', start: '18:00', minutes: 30 }],
      },
      true,
    )
    if (!built.ok) throw new Error(built.error)
    const card = sent('proposeHabit', built.proposal)
    await confirmThrice(card, '[CONFIRMED] Swim — habit from 2031-03-24, Mon 18:00–18:30')
    const rows = await db.select().from(eventSeries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: card.id, userId: OWNER, tracked: true })
  })

  it.each([
    ['on, and turned off since', true, {}, false],
    ['off, and turned on since', false, {}, false],
    ['off, with its details asked to be shared', false, { shared: true }, true],
  ])('proposed with sharing %s', async (_, on, block, shared) => {
    const built = buildHabitProposal(
      {
        title: 'Swim',
        date: '2031-03-24',
        sessions: [{ day: 'Mon', start: '18:00', minutes: 30 }],
        details: [{ kind: 'note', text: 'Bring a towel', ...block }],
      },
      on,
    )
    if (!built.ok) throw new Error(built.error)
    await db.insert(calendarPrefs).values({ userId: OWNER, shareDetailsByDefault: !on })
    expect(await confirm(sent('proposeHabit', built.proposal))).toEqual(['done'])
    const [row] = await db.select({ details: eventSeries.details }).from(eventSeries)
    expect(row?.details).toMatchObject([{ text: 'Bring a towel', shared }])
  })
})

describe('the warning of a card to add', () => {
  it('names the fixed events of its person alone', async () => {
    const clock = { now: new Date(), use24h: true }
    const [card] = cardsFromTool({
      toolName: 'proposeEvent',
      output: EVENT,
      timeZone: ZONE,
      clock,
    }) as [NewChatCard]
    await newEvent(OTHER, true)
    await newEvent(OWNER)
    expect((await withOverlapNote(OWNER, card)).notes).toEqual([])
    await newEvent(OWNER, true)
    expect((await withOverlapNote(OWNER, card)).notes).toEqual([
      'This overlaps a fixed event: Row.',
    ])
  })
})

describe('a measure entry', () => {
  it('is one entry of Cy and one line however often it is sent', async () => {
    const measureId = await newMeasure(OWNER)
    const card = entryCard(measureId)
    const date = card.proposal['date'] as string
    await confirmThrice(card, `[CONFIRMED] Logged 80.5 kg for Body weight on ${date}`)
    const rows = await db.select().from(measureEntries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: card.id, userId: OWNER, measureId, source: 'cy' })
  })

  it('for a measure of someone else is missing, like one that never was', async () => {
    expect(await confirm(entryCard(await newMeasure(OTHER)))).toEqual(['missing'])
    expect(await confirm(entryCard(randomUUID()))).toEqual(['missing'])
    // Nor does a unit it does not take tell that it is there.
    const pages = randomUUID()
    const theirs = { id: pages, userId: OTHER, name: 'Pages', freeUnit: 'pages' }
    await db.insert(measures).values({ ...theirs, dimension: 'free' })
    expect(await confirm(entryCard(pages))).toEqual(['missing'])
    expect(await db.select().from(measureEntries)).toEqual([])
    expect(await lines()).toEqual([])
  })

  it('under the id of an entry of someone else is failed', async () => {
    const theirs = await newMeasure(OTHER)
    const id = randomUUID()
    await db.insert(measureEntries).values({
      id,
      userId: OTHER,
      measureId: theirs,
      value: 70,
      localDate: '2026-12-01',
      occurredAt: new Date(),
      source: 'manual',
    })
    expect(await confirm({ ...entryCard(await newMeasure(OWNER)), id })).toEqual(['failed'])
    const rows = await db.select().from(measureEntries)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ userId: OTHER, value: 70 })
    expect(await lines()).toEqual([])
  })
})

describe('the chat', () => {
  it('of someone else, deleted or never there gets one answer, and nothing is saved', async () => {
    const theirs = randomUUID()
    const deleted = randomUUID()
    await db.insert(conversations).values([
      { id: theirs, userId: OTHER },
      { id: deleted, userId: OWNER, deletedAt: new Date() },
    ])
    const bodies = []
    for (const chat of [theirs, deleted, randomUUID(), 'no-id']) {
      const res = await post([sent('proposeEvent', EVENT)], chat)
      expect(res.status).toBe(NOT_FOUND)
      bodies.push(await res.text())
    }
    expect(new Set(bodies).size).toBe(1)
    expect(await db.select().from(events)).toEqual([])
    expect(await lines(theirs)).toEqual([])
  })

  it('and the card are the same ones with their ids in upper case', async () => {
    const card = sent('proposeEvent', EVENT)
    const loud = { ...card, id: card.id.toUpperCase() }
    const res = await post([loud], chatId.toUpperCase())
    expect(await res.json()).toEqual({ results: [{ id: card.id, outcome: 'done' }] })
    expect(await confirm(card)).toEqual(['done'])
    expect(await lines()).toHaveLength(1)
  })

  it('that already declined a card saves nothing for it, in either case of its id', async () => {
    const card = sent('proposeEvent', EVENT)
    const content = denyLine('Row', '')
    await db
      .insert(messages)
      .values({ conversationId: chatId, role: 'user', content, clientMessageId: card.id })
    expect(await confirm(card)).toEqual(['declined'])
    const loud = await post([{ ...card, id: card.id.toUpperCase() }])
    expect(await loud.json()).toEqual({ results: [{ id: card.id, outcome: 'declined' }] })
    expect(await db.select().from(events)).toEqual([])
  })
})
