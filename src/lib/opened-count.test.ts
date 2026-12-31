import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { countOpenedSessionsSchema } from '@/lib/schemas/series'
import { fetchOpenedCount, openedCountInput, openedCountUrl } from './opened-count'

// The count's question as a URL and back, and the read the forms do.

const SERIES = '3f1c9d1e-5b7a-4c1e-9a52-0d6a5f0b7c11'
const EVENT = '3f1c9d1e-5b7a-4c1e-9a52-0d6a5f0b7c12'
const ASK = { seriesId: SERIES, visibility: 'public' } as const

const fetchMock = vi.fn<typeof fetch>()
const paramsOf = (query: string): URLSearchParams => new URL(query, 'http://localhost').searchParams

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('openedCountUrl and openedCountInput', () => {
  it.each([
    ['a level', ASK],
    [
      'every part, from an event, with a rule change',
      {
        seriesId: SERIES,
        eventId: EVENT,
        visibility: 'busy',
        locationVisible: true,
        descriptionVisible: true,
        sharedBlockIds: ['n1', 'a b&c=d'],
        changesRule: true,
      },
    ],
  ] as const)('carry %s there and back', (_name, ask) => {
    const url = openedCountUrl(ask)
    expect(url).toMatch(/^\/api\/series\/opened-count\?/)
    const input = openedCountInput(paramsOf(url))
    expect(input).toEqual(ask)
    expect(countOpenedSessionsSchema.safeParse(input).success).toBe(true)
  })

  it('leaves out a part that is there without a value', () => {
    expect(openedCountUrl({ ...ASK, eventId: undefined, locationVisible: undefined })).toBe(
      openedCountUrl(ASK),
    )
  })

  it.each([
    ['a user', `seriesId=${SERIES}&userId=user-2`],
    ['a part named twice', `seriesId=${SERIES}&seriesId=${EVENT}`],
    ['a share that is not on', `seriesId=${SERIES}&locationVisible=false`],
    ['a part of another name', `seriesId=${SERIES}&__proto__=x`],
    ['no series', 'visibility=public'],
  ])('leave %s for the schema to refuse', (_name, query) => {
    const input = openedCountInput(new URLSearchParams(query))
    expect(countOpenedSessionsSchema.safeParse(input).success).toBe(false)
  })
})

describe('fetchOpenedCount', () => {
  it('reads the number with a plain, uncached request', async () => {
    fetchMock.mockResolvedValue(Response.json({ count: 7 }))
    await expect(fetchOpenedCount(ASK)).resolves.toBe(7)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      openedCountUrl(ASK),
      expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
    )
  })

  it.each([400, 429, 500])('knows no number after a %s', async (status) => {
    fetchMock.mockResolvedValue(Response.json({ error: 'no' }, { status }))
    await expect(fetchOpenedCount(ASK)).resolves.toBeNull()
  })

  it('throws what the signed-out notice knows after a 401', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 }))
    await expect(fetchOpenedCount(ASK)).rejects.toThrow(SIGNED_OUT_ACTION_MESSAGE)
  })

  it('knows no number once the wait is over', async () => {
    const wait = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(wait.signal)
    fetchMock.mockImplementation(async () => {
      wait.abort()
      throw new DOMException('The operation timed out.', 'TimeoutError')
    })
    await expect(fetchOpenedCount(ASK)).resolves.toBeNull()
  })

  it('throws a request that failed, and an answer that is no count', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    await expect(fetchOpenedCount(ASK)).rejects.toThrow('offline')
    fetchMock.mockResolvedValueOnce(Response.json({ count: 'many' }))
    await expect(fetchOpenedCount(ASK)).rejects.toThrow()
  })
})
