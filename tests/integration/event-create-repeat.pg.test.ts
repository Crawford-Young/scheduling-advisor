import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A one-off create sent twice on a real Postgres (docs/agents/chat.md, "A
// second Confirm makes nothing twice"). A proposal card sends the event's id;
// when the first answer is lost the same create runs again under that id, and
// must answer with the one event it made. Only the session (auth()), the
// limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { eq, inArray } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { createEvents } from '@/server/actions/chat-mutations'
import { createEvent } from '@/server/actions/events'
import { EVENT_ROW_COLUMNS } from '@/server/row-columns'
import { resetDatabase } from '../e2e/support/database'

const OWNER = 'd0b20000-0000-4000-8000-000000000001'
const OTHER = 'd0b20000-0000-4000-8000-000000000002'
const EVENT_ID = 'd0b20000-0000-4000-8000-0000000000e1'
const DETAILS = {
  title: 'Evening swim',
  startAt: '2027-02-01T18:00:00.000Z',
  endAt: '2027-02-01T19:00:00.000Z',
}
const CREATE = { id: EVENT_ID, ...DETAILS }

function signIn(userId: string): void {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as never)
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-repeat@example.test', name: 'Owner', username: 'pg_repeat' },
    { id: OTHER, email: 'pg-repeat-2@example.test', name: 'Other', username: 'pg_repeat_2' },
  ])
})

beforeEach(() => signIn(OWNER))

afterEach(async () => {
  await db.delete(events).where(inArray(events.userId, [OWNER, OTHER]))
})

const eventsOf = (userId: string) =>
  db.select(EVENT_ROW_COLUMNS).from(events).where(eq(events.userId, userId))

describe('a one-off create sent twice under one id', () => {
  it('makes one event, and answers both times with it', async () => {
    const first = await createEvent(CREATE)
    const second = await createEvent(CREATE)

    const stored = await eventsOf(OWNER)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ id: EVENT_ID, title: CREATE.title })
    expect(first).toEqual({ data: stored[0] })
    expect(second).toEqual({ data: stored[0] })
  })

  it('makes one event when both arrive at once', async () => {
    const results = await Promise.all([createEvent(CREATE), createEvent(CREATE)])

    const stored = await eventsOf(OWNER)
    expect(stored).toHaveLength(1)
    expect(results).toEqual([{ data: stored[0] }, { data: stored[0] }])
  })

  it("is refused under another person's event id, and tells nothing of that event", async () => {
    signIn(OTHER)
    await createEvent({ ...CREATE, title: 'Private dinner' })
    const before = await eventsOf(OTHER)
    signIn(OWNER)

    expect(await createEvent(CREATE)).toEqual({ error: 'Insert failed' })

    expect(await eventsOf(OWNER)).toEqual([])
    expect(await eventsOf(OTHER)).toEqual(before)
  })

  it('makes two events when the creates carry no id', async () => {
    await createEvent(DETAILS)
    await createEvent(DETAILS)

    expect(await eventsOf(OWNER)).toHaveLength(2)
  })
})

describe('a bulk create', () => {
  it('gives every event an id of its own, whatever id was sent', async () => {
    const result = await createEvents({ events: [CREATE, CREATE] })

    expect('data' in result).toBe(true)
    const ids = (await eventsOf(OWNER)).map((row) => row.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids).not.toContain(EVENT_ID)
  })
})
