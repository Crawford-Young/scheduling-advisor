import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The browser-captured time zone and the MCP schedule read on a real Postgres
// (#362 follow-up): `captureTimeZone` writes `users.timezone` only while it is
// still the default UTC, and `get_schedule` with no zone then reads that stored
// zone, so the day the person asks for is cut where THEIR midnight is. The
// event sits at 03:00 UTC, which is 23:00 the evening before in New York, so
// the UTC day and the New York day name different dates for it. Only the
// session (auth()), the limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { captureTimeZone } from '@/server/actions/time-zone'
import type { McpScope } from '@/server/mcp/actor'
import { createMcpServer } from '@/server/mcp/server'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'

const PERSON = '36200000-0000-4000-8000-000000000362'
const EVERY_SCOPE: readonly McpScope[] = ['cybond.read', 'cybond.write', 'cybond.checkins']
const NEW_YORK = 'America/New_York'
const OTHER_ZONE = 'Asia/Tokyo'
/** 23:00 on 9 May in New York (EDT, UTC-4), 03:00 on 10 May in UTC. */
const EVENT_START = new Date('2027-05-10T03:00:00Z')
const EVENT_END = new Date('2027-05-10T04:00:00Z')
const UTC_DAY = '2027-05-10'
const NEW_YORK_DAY = '2027-05-09'

async function storedZone(): Promise<string> {
  const [row] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, PERSON))
  return row!.timezone
}

/**
 * `get_schedule` through the in-process MCP server, for the day, with no zone
 * argument. The actor carries the stored zone, as the endpoint builds it from the
 * connection record; `get_schedule` falls back to the actor's zone when none is passed.
 */
async function scheduleOf(day: string): Promise<{ timeZone: string; titles: string[] }> {
  const connection = await connectTo(
    createMcpServer({
      userId: PERSON,
      grantId: 'pg-zone-grant',
      clientName: 'pg-zone-client',
      scopes: EVERY_SCOPE,
      timeZone: await storedZone(),
      planActive: true,
    }),
  )
  const reply = await connection.request('tools/call', {
    name: 'get_schedule',
    arguments: { from: day, to: day },
  })
  expect(reply.error).toBeUndefined()
  const content = (reply.result as ToolCallReply).structuredContent!
  return {
    timeZone: content.timeZone as string,
    titles: (content.events as readonly { readonly title: string }[]).map((e) => e.title),
  }
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: PERSON, email: 'pg-362@example.test', name: 'Person', username: 'pg_362' })
  await db
    .insert(events)
    .values({ userId: PERSON, title: 'Late run', startAt: EVENT_START, endAt: EVENT_END })
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: PERSON } } as never)
})

describe('captureTimeZone then the MCP get_schedule read', () => {
  it('reads the schedule in UTC while the zone is the unset default', async () => {
    expect(await storedZone()).toBe('UTC')

    expect(await scheduleOf(UTC_DAY)).toEqual({ timeZone: 'UTC', titles: ['Late run'] })
    expect(await scheduleOf(NEW_YORK_DAY)).toEqual({ timeZone: 'UTC', titles: [] })
  })

  it('stores the captured zone, and the schedule is then cut at the person’s midnight', async () => {
    const result = await captureTimeZone({ timeZone: NEW_YORK })

    expect(result).toEqual({ data: { written: true } })
    expect(await storedZone()).toBe(NEW_YORK)
    expect(await scheduleOf(NEW_YORK_DAY)).toEqual({ timeZone: NEW_YORK, titles: ['Late run'] })
    expect(await scheduleOf(UTC_DAY)).toEqual({ timeZone: NEW_YORK, titles: [] })
  })

  it('never overwrites a zone that is already stored', async () => {
    const result = await captureTimeZone({ timeZone: OTHER_ZONE })

    expect(result).toEqual({ data: { written: false } })
    expect(await storedZone()).toBe(NEW_YORK)
    expect((await scheduleOf(NEW_YORK_DAY)).timeZone).toBe(NEW_YORK)
  })
})
