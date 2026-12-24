import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The device cap on a real Postgres (docs/agents/testing-and-qa.md, "Postgres
// integration tests"): which rows a save evicts is decided by the batch's own
// SQL, so only the session and the limiter are mocked.

const session = vi.hoisted(() => ({ userId: '' }))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: session.userId } }) }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: async () => 'ok' }))

import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { pushSubscriptions, users } from '@/db/schema'
import { MAX_PUSH_DEVICES } from '@/lib/schemas/push-subscription'
import { subscribeToPush, unsubscribeFromPush } from '@/server/actions/push-subscriptions'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-00000000005a'
const OTHER = '5b000000-0000-4000-8000-00000000005b'
const MINUTE_MS = 60_000
const BASE = Date.UTC(2026, 11, 1, 9)
const CONCURRENT_SAVES = 5
/** Longer than the saves take to reach Postgres, so each evicts while another is uncommitted. */
const SLOW_EVICTION_SECONDS = 0.3
/** Within the slow eviction: long enough for the first save to have changed its row. */
const HEAD_START_MS = 100

function endpointOf(name: string): string {
  return `https://fcm.googleapis.com/fcm/send/${name}`
}

/** `count` devices, one a minute, oldest first: `<prefix>-0` is the oldest. */
async function plantDevices(userId: string, prefix: string, count: number): Promise<string[]> {
  const endpoints = Array.from({ length: count }, (_, index) => endpointOf(`${prefix}-${index}`))
  await db.insert(pushSubscriptions).values(
    endpoints.map((endpoint, index) => ({
      userId,
      endpoint,
      p256dh: 'planted',
      auth: 'planted',
      createdAt: new Date(BASE + index * MINUTE_MS),
    })),
  )
  return endpoints
}

/** Runs `saves` while every eviction holds its transaction open, so the saves overlap. */
async function whileEvictionsAreSlow(saves: () => Promise<unknown>): Promise<void> {
  await db.execute(sql`
    create function slow_push_eviction() returns trigger language plpgsql as $$
    begin
      perform pg_sleep(${sql.raw(String(SLOW_EVICTION_SECONDS))});
      return null;
    end $$`)
  await db.execute(sql`
    create trigger slow_push_eviction after delete on push_subscriptions
    for each statement execute function slow_push_eviction()`)
  try {
    await saves()
  } finally {
    await db.execute(sql`drop function slow_push_eviction() cascade`)
  }
}

async function devicesOf(userId: string): Promise<string[]> {
  const rows = await db
    .select({ endpoint: pushSubscriptions.endpoint })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .orderBy(asc(pushSubscriptions.createdAt), asc(pushSubscriptions.endpoint))
  return rows.map((row) => row.endpoint)
}

function save(endpoint: string): ReturnType<typeof subscribeToPush> {
  return subscribeToPush({ endpoint, p256dh: 'fresh', auth: 'fresh' })
}

describe('the push device cap on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values([
      { id: OWNER, email: 'push-owner@example.com' },
      { id: OTHER, email: 'push-other@example.com' },
    ])
  })

  beforeEach(async () => {
    await db.delete(pushSubscriptions)
    session.userId = OWNER
  })

  it('evicts nothing while the person is at or under the cap', async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES - 1)
    const fresh = endpointOf('fresh')

    expect(await save(fresh)).toMatchObject({ data: { endpoint: fresh, userId: OWNER } })
    expect(await devicesOf(OWNER)).toEqual([...planted, fresh])
  })

  it("evicts the person's oldest device past the cap, and no one else's", async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES)
    const others = await plantDevices(OTHER, 'other', MAX_PUSH_DEVICES + 1)
    const fresh = endpointOf('fresh')

    await save(fresh)

    expect(await devicesOf(OWNER)).toEqual([...planted.slice(1), fresh])
    expect(await devicesOf(OTHER)).toEqual(others)
  })

  it('evicts every row past the cap, not one', async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES + 3)
    const fresh = endpointOf('fresh')

    await save(fresh)

    expect(await devicesOf(OWNER)).toEqual([...planted.slice(4), fresh])
  })

  it('evicts nothing when a device at the cap saves itself again', async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES)

    await save(planted[0]!)

    expect(await devicesOf(OWNER)).toEqual(planted)
  })

  it('keeps the saved device even when its row is the oldest of all', async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES + 2)
    const [oldest] = planted

    expect(await save(oldest!)).toMatchObject({ data: { endpoint: oldest, p256dh: 'fresh' } })

    expect(await devicesOf(OWNER)).toEqual([oldest, ...planted.slice(3)])
  })

  it("keeps a device taken over from another person, whose row is older than all the taker's", async () => {
    const [shared] = await plantDevices(OTHER, 'shared', 1)
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES)
    await db
      .update(pushSubscriptions)
      .set({ createdAt: new Date(BASE - MINUTE_MS) })
      .where(eq(pushSubscriptions.endpoint, shared!))

    await save(shared!)

    expect(await devicesOf(OWNER)).toEqual([shared, ...planted.slice(1)])
    expect(await devicesOf(OTHER)).toEqual([])
  })

  it('holds the cap when several new devices save at once', async () => {
    await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES)
    const fresh = Array.from({ length: CONCURRENT_SAVES }, (_, index) =>
      endpointOf(`fresh-${index}`),
    )

    await whileEvictionsAreSlow(() => Promise.all(fresh.map(save)))

    const kept = await devicesOf(OWNER)
    expect(kept).toHaveLength(MAX_PUSH_DEVICES)
    expect(kept).toEqual(expect.arrayContaining(fresh))
  })

  it('leaves a device alone that another person takes over while it is being evicted', async () => {
    const planted = await plantDevices(OWNER, 'own', MAX_PUSH_DEVICES)
    await plantDevices(OTHER, 'other', MAX_PUSH_DEVICES)
    const [shared] = planted
    const fresh = endpointOf('fresh')

    await whileEvictionsAreSlow(async () => {
      session.userId = OTHER
      const takeover = save(shared!)
      await new Promise((resolve) => setTimeout(resolve, HEAD_START_MS))
      session.userId = OWNER
      await Promise.all([takeover, save(fresh)])
    })

    expect(await devicesOf(OTHER)).toContain(shared)
    expect(await devicesOf(OWNER)).toEqual([...planted.slice(1), fresh])
  })

  it('unsubscribe removes a stored row whose host is not a supported push service', async () => {
    const old = 'https://push.example.com/old'
    const [kept] = await plantDevices(OWNER, 'own', 1)
    await db
      .insert(pushSubscriptions)
      .values({ userId: OWNER, endpoint: old, p256dh: 'planted', auth: 'planted' })

    expect(await unsubscribeFromPush(old)).toEqual({ data: { success: true } })
    expect(await devicesOf(OWNER)).toEqual([kept])
  })
})
