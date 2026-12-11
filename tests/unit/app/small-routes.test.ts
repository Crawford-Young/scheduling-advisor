import { describe, it, expect, vi } from 'vitest'

const { mockHandleFeedback, mockHandlers } = vi.hoisted(() => ({
  mockHandleFeedback: vi.fn(),
  mockHandlers: { GET: vi.fn(), POST: vi.fn() },
}))

vi.mock('@/server/feedback', () => ({ handleFeedbackRequest: mockHandleFeedback }))
vi.mock('@/auth', () => ({ handlers: mockHandlers }))

import manifest from '@/app/manifest'
import sitemap from '@/app/sitemap'
import { GET as health } from '@/app/api/health/route'
import { POST as feedback } from '@/app/api/feedback/route'
import * as nextAuthRoute from '@/app/api/auth/[...nextauth]/route'
import { webAppManifest } from '@/lib/web-app-manifest'
import { SITE_URL, STATIC_ROUTES } from '@/lib/site-routes'

describe('small app routes', () => {
  it('manifest serves the web app manifest', () => {
    expect(manifest()).toEqual(webAppManifest())
  })

  it('sitemap lists every static route under the site origin', () => {
    const urls = sitemap().map((entry) => entry.url)
    for (const route of STATIC_ROUTES) {
      expect(urls).toContain(`${SITE_URL}${route}`)
    }
  })

  it('health answers ok', async () => {
    const res = health()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('feedback hands the request to the feedback handler and returns its response', async () => {
    const response = new Response(null, { status: 204 })
    mockHandleFeedback.mockResolvedValueOnce(response)
    const req = new Request('http://localhost/api/feedback', { method: 'POST' })
    expect(await feedback(req)).toBe(response)
    expect(mockHandleFeedback).toHaveBeenCalledWith(req)
  })

  it('the Auth.js route re-exports the handlers GET and POST', () => {
    expect(nextAuthRoute.GET).toBe(mockHandlers.GET)
    expect(nextAuthRoute.POST).toBe(mockHandlers.POST)
  })
})
