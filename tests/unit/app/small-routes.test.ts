import { describe, it, expect, vi } from 'vitest'

const { mockHandleFeedback, mockGoogleCallback } = vi.hoisted(() => ({
  mockHandleFeedback: vi.fn(),
  mockGoogleCallback: vi.fn(),
}))

vi.mock('@/server/feedback', () => ({ handleFeedbackRequest: mockHandleFeedback }))
vi.mock('@/auth', () => ({ handleGoogleCallback: mockGoogleCallback }))

import manifest from '@/app/manifest'
import sitemap from '@/app/sitemap'
import { GET as health } from '@/app/api/health/route'
import { POST as feedback } from '@/app/api/feedback/route'
import * as googleCallback from '@/app/api/auth/callback/google/route'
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

  it('the Google callback hands its request to the sign-in, and takes only a GET', async () => {
    const response = new Response(null, { status: 302 })
    mockGoogleCallback.mockResolvedValueOnce(response)
    const req = new Request('http://localhost/api/auth/callback/google?code=c&state=s')
    expect(await googleCallback.GET(req)).toBe(response)
    expect(mockGoogleCallback).toHaveBeenCalledWith(req)
    expect(Object.keys(googleCallback)).toEqual(['GET'])
  })
})
