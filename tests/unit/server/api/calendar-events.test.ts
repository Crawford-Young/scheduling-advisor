import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockAuth = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: mockAuth }))
const mockLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
const mockCreateEvent = vi.hoisted(() => vi.fn())
vi.mock('@/server/services', () => ({
  getCalendarService: vi.fn().mockResolvedValue({
    createEvent: mockCreateEvent,
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))

import { NextRequest } from 'next/server'
import * as route from '@/app/api/calendar/events/route'
import { POST } from '@/app/api/calendar/events/route'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { logger } from '@/lib/logger'

function postReq(): NextRequest {
  return new NextRequest('http://localhost/api/calendar/events', {
    method: 'POST',
    body: JSON.stringify({
      title: 'T',
      start: '2026-07-01T10:00:00Z',
      end: '2026-07-01T11:00:00Z',
    }),
  })
}

describe('/api/calendar/events', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    mockLimit.mockResolvedValue({ success: true })
  })

  it('exports no GET handler (insert-only Calendar use)', () => {
    expect(route).not.toHaveProperty('GET')
  })
  it('POST 403 calendar_not_connected', async () => {
    mockCreateEvent.mockRejectedValue(new CalendarNotConnectedError())
    const res = await POST(postReq())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'calendar_not_connected' })
  })
  it('POST 201-shape happy path', async () => {
    mockCreateEvent.mockResolvedValue({ id: 'e1' })
    const res = await POST(postReq())
    expect(res.status).toBe(200)
  })
  it('401 unauthenticated', async () => {
    mockAuth.mockResolvedValue(null as never)
    expect((await POST(postReq())).status).toBe(401)
  })
  it('429 when rate limited', async () => {
    mockLimit.mockResolvedValue({ success: false })
    expect((await POST(postReq())).status).toBe(429)
    expect(mockCreateEvent).not.toHaveBeenCalled()
  })
  it('400 for an invalid body', async () => {
    const req = new NextRequest('http://localhost/api/calendar/events', {
      method: 'POST',
      body: JSON.stringify({ title: '' }),
    })
    expect((await POST(req)).status).toBe(400)
    expect(mockCreateEvent).not.toHaveBeenCalled()
  })
  it('500 and logs when the service throws anything else', async () => {
    mockCreateEvent.mockRejectedValue(new Error('boom'))
    const res = await POST(postReq())
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to create event' })
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Failed to create calendar event',
    )
  })
})
