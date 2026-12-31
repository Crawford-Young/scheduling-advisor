import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { globalSearch } from '@/server/actions/search'
import { resetDatabase } from '../e2e/support/database'

// The events of the global search on Postgres: a series takes one place, at the
// occurrence that sorts first; one-offs each take their own.
const signedIn = vi.hoisted(() => ({ id: '' }))
vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: signedIn.id } }) }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: async () => 'ok' }))

const DAY_MS = 86_400_000

function inDays(days: number): Date {
  return new Date(Date.now() + days * DAY_MS)
}

async function addUser(name: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({ email: `${name}@example.com` })
    .returning({ id: users.id })
  return row!.id
}

/** A weekly series with one event per entry of `days` (days from now). */
async function addSeries(userId: string, title: string, days: readonly number[]): Promise<void> {
  const [row] = await db
    .insert(eventSeries)
    .values({ userId, title, freq: 'weekly', weekdays: [1], startMinutes: 420, durationMin: 30 })
    .returning({ id: eventSeries.id })
  await db.insert(events).values(
    days.map((day) => ({
      userId,
      seriesId: row!.id,
      title: `${title} ${day}`,
      startAt: inDays(day),
    })),
  )
}

async function addOneOff(userId: string, title: string, day: number | null): Promise<void> {
  await db.insert(events).values({ userId, title, startAt: day === null ? null : inDays(day) })
}

async function found(query: string): Promise<readonly string[]> {
  const result = await globalSearch({ query })
  if (!('data' in result)) throw new Error(JSON.stringify(result.error))
  return result.data.events.map((event) => event.title)
}

beforeEach(async () => {
  await resetDatabase()
  signedIn.id = await addUser('owner')
})

describe('the events of the global search', () => {
  it('shows a series once, at its next occurrence, and the one-offs around it', async () => {
    await addSeries(signedIn.id, 'Gym', [-14, -7, -1, 3, 10, 17, 24, 31, 38, 45])
    await addOneOff(signedIn.id, 'Gym induction', 20)
    await addOneOff(signedIn.id, 'Gym tour', 1)
    await addOneOff(signedIn.id, 'Gym trial', -2)
    await addOneOff(signedIn.id, 'Gym someday', null)
    expect(await found('gym')).toEqual([
      'Gym tour',
      'Gym 3',
      'Gym induction',
      'Gym trial',
      'Gym someday',
    ])
  })

  it('shows a series that is over at its last occurrence', async () => {
    await addSeries(signedIn.id, 'Gym', [-30, -9, -16])
    expect(await found('gym')).toEqual(['Gym -9'])
  })

  it('takes the occurrence that matches, not the next of the series', async () => {
    await addSeries(signedIn.id, 'Gym', [3, 10])
    expect(await found('gym 10')).toEqual(['Gym 10'])
  })

  it('keeps two series of one name apart, and one-offs of one name too', async () => {
    await addSeries(signedIn.id, 'Gym', [2, 9])
    await addSeries(signedIn.id, 'Gym', [4, 11])
    await addOneOff(signedIn.id, 'Gym', 5)
    await addOneOff(signedIn.id, 'Gym', 6)
    expect(await found('gym')).toEqual(['Gym 2', 'Gym 4', 'Gym', 'Gym'])
  })

  it('returns the nearest eight, and nothing of another person', async () => {
    const other = await addUser('other')
    await addSeries(other, 'Gym other', [1])
    for (let day = 10; day >= 1; day -= 1) await addOneOff(signedIn.id, `Gym day ${day}`, day)
    expect(await found('gym')).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((day) => `Gym day ${day}`))
  })
})
