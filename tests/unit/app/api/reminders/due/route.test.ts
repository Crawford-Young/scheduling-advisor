// The due reminders read (#822). It is a route handler and not a server action:
// Next queues server actions one at a time, so a background read sent as one
// holds back a save made while it is in the air.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('@/server/queries/reminders', () => ({ getDueReminders: vi.fn() }))

import { GET } from '@/app/api/reminders/due/route'
import { auth } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import { getDueReminders } from '@/server/queries/reminders'

const DUE = [
  {
    id: 'event-1',
    title: 'Strength',
    startAt: '2026-12-10T10:00:00.000Z',
    endAt: '2026-12-10T11:00:00.000Z',
  },
]
const URL_DUE = 'http://localhost/api/reminders/due'

/** Calls the handler as Next would, with a request it has no business reading. */
function read(url: string = URL_DUE): Promise<Response> {
  const handler = GET as (request: Request) => Promise<Response>
  return handler(new Request(url))
}

/** A 200 the browser may not keep, with this body. */
async function expectAnswer(response: Response, body: unknown): Promise<void> {
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  await expect(response.json()).resolves.toEqual(body)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  vi.mocked(getDueReminders).mockResolvedValue(DUE)
})

describe('GET /api/reminders/due', () => {
  it('returns the session user’s due reminders, not to be stored', async () => {
    await expectAnswer(await read(), DUE)
    expect(checkRateLimit).toHaveBeenCalledWith('user-1')
    expect(getDueReminders).toHaveBeenCalledTimes(1)
  })

  it('takes no input: a userId in the query changes nothing', async () => {
    await expectAnswer(await read(`${URL_DUE}?userId=user-2`), DUE)
    expect(checkRateLimit).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(getDueReminders).toHaveBeenCalledExactlyOnceWith()
  })

  it.each([
    ['no session', null],
    ['a session with no user id', { user: {} }],
  ])('answers 401 to %s, without reading', async (_name, session) => {
    vi.mocked(auth).mockResolvedValueOnce(session as never)
    const response = await read(`${URL_DUE}?userId=user-2`)
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' })
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(getDueReminders).not.toHaveBeenCalled()
  })

  it('answers an empty list when rate limited, without reading', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited')
    await expectAnswer(await read(), [])
    expect(getDueReminders).not.toHaveBeenCalled()
  })

  it('fails soft: a failed read reports and answers an empty list', async () => {
    const error = new Error('db down')
    vi.mocked(getDueReminders).mockRejectedValueOnce(error)
    await expectAnswer(await read(), [])
    expect(reportError).toHaveBeenCalledExactlyOnceWith(error)
  })
})
