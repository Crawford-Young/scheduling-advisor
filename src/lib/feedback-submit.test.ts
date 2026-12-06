import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedbackReport } from '@crawfordyoung/ui'
import {
  FEEDBACK_ENDPOINT,
  FEEDBACK_SEND_FAILED,
  FEEDBACK_SUBMIT_TIMEOUT_MS,
  FEEDBACK_UNREACHABLE,
  submitFeedback,
} from '@/lib/feedback-submit'

const report: FeedbackReport = {
  title: 'Chip will not move',
  description: '',
  context: {
    route: '/calendar',
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    userAgent: 'Mozilla/5.0',
    buildSha: null,
    network: [],
    console: [],
  },
}

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('submitFeedback', () => {
  it('posts the report as JSON to the feedback route with a timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    fetchMock.mockResolvedValue(Response.json({ issueUrl: 'https://github.com/a/b/issues/7' }))
    await submitFeedback(report)
    expect(timeout).toHaveBeenCalledWith(FEEDBACK_SUBMIT_TIMEOUT_MS)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(FEEDBACK_ENDPOINT)
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('resolves with the filed issue url', async () => {
    fetchMock.mockResolvedValue(Response.json({ issueUrl: 'https://github.com/a/b/issues/7' }))
    await expect(submitFeedback(report)).resolves.toEqual({
      url: 'https://github.com/a/b/issues/7',
    })
  })

  it('resolves without a url when the response names none', async () => {
    fetchMock.mockResolvedValue(Response.json({}))
    await expect(submitFeedback(report)).resolves.toEqual({})
  })

  it("rejects with the route's message when it gives one", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ error: 'invalid_request', message: 'title: required' }, { status: 400 }),
    )
    await expect(submitFeedback(report)).rejects.toThrow('title: required')
  })

  it.each([
    ['a bare 404', new Response(null, { status: 404 })],
    ['a message-free 500', Response.json({ error: 'internal_error' }, { status: 500 })],
    ['a non-JSON 502', new Response('Bad gateway', { status: 502 })],
  ])('rejects with a generic message on %s', async (_name, response) => {
    fetchMock.mockResolvedValue(response)
    await expect(submitFeedback(report)).rejects.toThrow(FEEDBACK_SEND_FAILED)
  })

  it('rejects with a plain message when the request never completes', async () => {
    fetchMock.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'))
    await expect(submitFeedback(report)).rejects.toThrow(FEEDBACK_UNREACHABLE)
  })
})
