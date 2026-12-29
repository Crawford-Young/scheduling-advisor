import { beforeEach, describe, expect, it, vi } from 'vitest'

const reportMessage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportMessage }))

import { checkInSchema } from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { toApiCheckIn } from '@/server/core/app-check-in-shape'

const ROW = {
  id: 'check-in-1',
  routeId: null,
  updatedAt: new Date('2026-01-05T09:30:00.123Z'),
} as const
const AT = '2026-01-05T09:30:00.123Z'
const DONE = { itemId: 'squat', status: 'done' } as const
const SKIPPED = { itemId: 'row', status: 'skipped' } as const

beforeEach(() => {
  reportMessage.mockReset()
})

describe('toApiCheckIn', () => {
  it('reads a day check-in, its note only when there is one', () => {
    const withNote = toApiCheckIn({ ...ROW, results: wholeEventResults('did', 'Felt good') })
    expect(withNote).toEqual({ kind: 'day', answer: 'did', note: 'Felt good', checkedInAt: AT })
    expect(toApiCheckIn({ ...ROW, results: wholeEventResults('didnt', undefined) })).toEqual({
      kind: 'day',
      answer: 'didnt',
      note: null,
      checkedInAt: AT,
    })
  })

  it('reads a session check-in with its route and every result', () => {
    const answer = toApiCheckIn({ ...ROW, routeId: 'default', results: [DONE, SKIPPED] })
    expect(answer).toEqual({
      kind: 'session',
      answer: 'did',
      routeId: 'default',
      results: [DONE, SKIPPED],
      checkedInAt: AT,
    })
    expect(checkInSchema.safeParse(answer).success).toBe(true)
  })

  it.each([
    ['results that are not results', 'default', { nonsense: true }],
    ['a row with no route whose results are not the day’s one', null, [DONE, SKIPPED]],
  ])(
    'answers null for %s, reporting the row’s id and none of its content',
    (_, routeId, results) => {
      expect(toApiCheckIn({ ...ROW, routeId, results })).toBeNull()
      expect(reportMessage).toHaveBeenCalledExactlyOnceWith(
        'Invalid check-in results on check-in check-in-1',
      )
    },
  )
})
