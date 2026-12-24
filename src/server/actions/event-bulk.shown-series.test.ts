import { beforeEach, describe, expect, it, vi } from 'vitest'

// The second argument of "All in series" (cybond-specs#57): the series the page
// showed the event in. It is the client's word, so it is checked here and only
// ever handed on as an option beside the session's own user.

const sessionUserId = vi.hoisted(() => vi.fn())
const updateSeriesOccurrencesFor = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/server/session-user', () => ({ sessionUserId }))
vi.mock('@/server/core/series-edit', () => ({ updateSeriesOccurrencesFor }))
vi.mock('@/server/event-moves', () => ({ everyRowWritable: vi.fn(), moveEventRows: vi.fn() }))

import { updateSeriesOccurrences } from '@/server/actions/event-bulk'

const USER = 'user-123'
const SERIES = '660e8400-e29b-41d4-a716-446655440001'
const INPUT = { eventId: '550e8400-e29b-41d4-a716-446655440000', fields: { title: 'Renamed' } }

beforeEach(() => {
  vi.resetAllMocks()
  sessionUserId.mockResolvedValue(USER)
  updateSeriesOccurrencesFor.mockResolvedValue({ data: { count: 2 } })
})

describe('updateSeriesOccurrences and the series the page showed', () => {
  it('hands it to the core beside the input, for the session user', async () => {
    expect(await updateSeriesOccurrences(INPUT, SERIES)).toEqual({ data: { count: 2 } })
    expect(updateSeriesOccurrencesFor).toHaveBeenCalledTimes(1)
    expect(updateSeriesOccurrencesFor).toHaveBeenCalledWith(USER, INPUT, { shownSeriesId: SERIES })
  })

  // A tab from before this argument existed.
  it('saves without one', async () => {
    expect(await updateSeriesOccurrences(INPUT)).toEqual({ data: { count: 2 } })
    expect(updateSeriesOccurrencesFor).toHaveBeenCalledWith(USER, INPUT, {
      shownSeriesId: undefined,
    })
  })

  it.each([
    ['a word', 'series-1'],
    ['null', null],
    ['an object', { unlessFixed: false }],
  ])('refuses %s and reaches no write', async (_what, shown) => {
    expect(await updateSeriesOccurrences(INPUT, shown)).toHaveProperty('error')
    expect(updateSeriesOccurrencesFor).not.toHaveBeenCalled()
  })

  it('answers a signed-out caller first', async () => {
    sessionUserId.mockResolvedValue({ error: 'Unauthorized' })
    expect(await updateSeriesOccurrences(INPUT, SERIES)).toEqual({ error: 'Unauthorized' })
    expect(updateSeriesOccurrencesFor).not.toHaveBeenCalled()
  })
})
