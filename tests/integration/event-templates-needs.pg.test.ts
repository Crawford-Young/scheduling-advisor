import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The gear a template needs, on a real Postgres: create stores the cleaned
// names, the owner's read and an edit carry them, an edit that leaves them
// out keeps them, edits from two pages both land, a row written without the column (as the code before it does)
// needs nothing, and the CHECK refuses what is not a list. Only the session
// (auth()), the limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventTemplates, users } from '@/db/schema'
import { createTemplate, editTemplate } from '@/server/actions/event-templates'
import { getMyTemplates } from '@/server/queries/event-templates'
import { resetDatabase } from '../e2e/support/database'

const PERSON = '42000000-0000-4000-8000-000000000042'
const FIELDS = {
  name: 'Leg day',
  title: 'Legs',
  durationMinutes: 45,
  allDay: false,
  color: null,
  details: [],
}
const CHECK_VIOLATION = '23514'

async function storedNeeds(id: string): Promise<unknown> {
  const [row] = await db
    .select({ needs: eventTemplates.needs })
    .from(eventTemplates)
    .where(eq(eventTemplates.id, id))
  return row!.needs
}

async function created(needs: readonly string[]): Promise<string> {
  const result = await createTemplate({ ...FIELDS, needs })
  if (!('data' in result)) throw new Error(`create refused: ${result.code}`)
  return result.data.id
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: PERSON, email: 'pg-needs@example.test', name: 'Person', username: 'pg_needs' })
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: PERSON } } as never)
  await db.delete(eventTemplates).where(eq(eventTemplates.userId, PERSON))
})

describe('the gear a template needs on Postgres', () => {
  it('create stores the cleaned names and the owner reads them back', async () => {
    const id = await created([' Yoga   mat ', 'Bench', 'yoga mat'])

    expect(await storedNeeds(id)).toEqual(['Yoga mat', 'Bench'])
    expect((await getMyTemplates()).map(({ needs }) => needs)).toEqual([['Yoga mat', 'Bench']])
  })

  it('an edit adds and removes names, and leaves the list alone when it names none', async () => {
    const id = await created(['Bench'])

    expect(await editTemplate({ id, title: 'Squats' })).toMatchObject({
      data: { title: 'Squats', needs: ['Bench'] },
    })
    expect(await storedNeeds(id)).toEqual(['Bench'])

    await editTemplate({ id, needs: { added: ['Desk'], removed: ['Bench'] } })
    expect(await storedNeeds(id)).toEqual(['Desk'])
    await editTemplate({ id, needs: { added: [], removed: ['Desk'] } })
    expect(await storedNeeds(id)).toEqual([])
  })

  it('edits saved at the same moment on two pages both land', async () => {
    const id = await created(['Bench'])

    const results = await Promise.all([
      editTemplate({ id, needs: { added: ['Desk'], removed: [] } }),
      editTemplate({ id, needs: { added: ['Rope'], removed: ['Bench'] } }),
      editTemplate({ id, name: 'Legs' }),
    ])

    expect(results.every((result) => 'data' in result)).toBe(true)
    expect(await storedNeeds(id)).toHaveLength(2)
    expect(await storedNeeds(id)).toEqual(expect.arrayContaining(['Desk', 'Rope']))
    expect(await getMyTemplates()).toMatchObject([{ name: 'Legs', title: 'Legs' }])
  })

  it("an edit of a block's text keeps its setting changed on another page", async () => {
    const note = { id: 'n1', kind: 'note', text: 'Bring water', shared: true } as const
    const made = await createTemplate({ ...FIELDS, details: [note] })
    if (!('data' in made)) throw new Error(`create refused: ${made.code}`)
    const { id } = made.data
    const base = { opened: ['n1'], edited: [] }
    const off = { details: [{ ...note, shared: false }], detailsSharedChanged: ['n1'] }
    await editTemplate({ id, details: { ...off, detailsBase: base } })

    const typed = { details: [{ ...note, text: 'Bring two' }], detailsSharedChanged: [] }
    await editTemplate({ id, details: { ...typed, detailsBase: { ...base, edited: ['n1'] } } })

    expect(await getMyTemplates()).toMatchObject([
      { details: [{ ...note, text: 'Bring two', shared: false }] },
    ])
  })

  it('a row written by code that does not know the column needs nothing', async () => {
    await db.execute(
      sql`INSERT INTO event_templates (user_id, name, title, duration_minutes) VALUES (${PERSON}, 'Old', 'Old', 30)`,
    )

    expect(await getMyTemplates()).toMatchObject([{ name: 'Old', needs: [] }])
  })

  it.each([['{"name": "Bench"}'], ['"Bench"'], ['null']])(
    'the CHECK refuses %s, which is not a list',
    async (value) => {
      const id = await created(['Bench'])
      const write = db.execute(
        sql`UPDATE event_templates SET needs = ${value}::jsonb WHERE id = ${id}`,
      )

      await expect(write).rejects.toMatchObject({ cause: { code: CHECK_VIOLATION } })
      expect(await storedNeeds(id)).toEqual(['Bench'])
    },
  )
})
