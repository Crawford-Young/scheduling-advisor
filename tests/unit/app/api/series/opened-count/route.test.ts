// The count beside a series save that shares more. It is a route handler and
// not a server action: Next queues a page's actions one at a time, so a save
// would wait behind a slow count (#822).
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ openedCountRatelimit: { limit: vi.fn() } }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('@/server/core/series-opened-count', () => ({ countOpenedSessionsFor: vi.fn() }))

import { GET } from '@/app/api/series/opened-count/route'
import { auth } from '@/auth'
import { openedCountUrl } from '@/lib/opened-count'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { openedCountRatelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'

const SERIES = '3f1c9d1e-5b7a-4c1e-9a52-0d6a5f0b7c11'

function read(query: string): Promise<Response> {
  return GET(new Request(`http://localhost/api/series/opened-count?${query}`))
}

/** An answer the browser may not keep, with this status and body. */
async function expectAnswer(response: Response, status: number, body: unknown): Promise<void> {
  expect(response.status).toBe(status)
  expect(response.headers.get('cache-control')).toBe('no-store')
  await expect(response.json()).resolves.toEqual(body)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  vi.mocked(countOpenedSessionsFor).mockResolvedValue({ data: { count: 12 } })
})

describe('GET /api/series/opened-count', () => {
  it('counts what the query asks for the session user, not to be stored', async () => {
    const ask = {
      seriesId: SERIES,
      visibility: 'friends',
      locationVisible: true,
      sharedBlockIds: ['n1', 'n&2'],
      changesRule: true,
    } as const

    const response = await GET(new Request(new URL(openedCountUrl(ask), 'http://localhost')))

    await expectAnswer(response, 200, { count: 12 })
    expect(countOpenedSessionsFor).toHaveBeenCalledExactlyOnceWith('user-1', ask)
  })

  it('has a limiter of its own, so a count spends nothing a save needs', async () => {
    await read(`seriesId=${SERIES}`)
    expect(checkRateLimit).toHaveBeenCalledExactlyOnceWith('user-1', {
      limiter: openedCountRatelimit,
    })

    vi.clearAllMocks()
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited')
    await expectAnswer(await read(`seriesId=${SERIES}`), 429, { error: 'Too many requests' })
    expect(countOpenedSessionsFor).not.toHaveBeenCalled()
  })

  it.each([
    ['no session', null],
    ['a session with no user id', { user: {} }],
  ])('answers 401 to %s, without reading', async (_name, session) => {
    vi.mocked(auth).mockResolvedValueOnce(session as never)
    await expectAnswer(await read(`seriesId=${SERIES}&userId=user-2`), 401, {
      error: 'Unauthorized',
    })
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(countOpenedSessionsFor).not.toHaveBeenCalled()
  })

  it('answers 400 to what the count refuses', async () => {
    vi.mocked(countOpenedSessionsFor).mockResolvedValueOnce({ error: { formErrors: ['no'] } })
    await expectAnswer(await read('seriesId=x'), 400, { error: { formErrors: ['no'] } })
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports a count that failed, and answers 500', async () => {
    const error = new Error('db down')
    vi.mocked(countOpenedSessionsFor).mockRejectedValueOnce(error)
    await expectAnswer(await read(`seriesId=${SERIES}`), 500, { error: 'Count failed' })
    expect(reportError).toHaveBeenCalledExactlyOnceWith(error)
  })
})
