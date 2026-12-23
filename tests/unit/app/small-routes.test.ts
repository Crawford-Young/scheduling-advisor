import { describe, it, expect, vi } from 'vitest'

const { mockHandleFeedback, mockHandlers } = vi.hoisted(() => ({
  mockHandleFeedback: vi.fn(),
  mockHandlers: { GET: vi.fn(), POST: vi.fn() },
}))

vi.mock('@/server/feedback', () => ({ handleFeedbackRequest: mockHandleFeedback }))
vi.mock('@/auth', () => ({ handlers: mockHandlers }))

import { NextRequest } from 'next/server'
import manifest from '@/app/manifest'
import sitemap from '@/app/sitemap'
import { GET as health } from '@/app/api/health/route'
import { POST as feedback } from '@/app/api/feedback/route'
import * as nextAuthRoute from '@/app/api/auth/[...nextauth]/route'
import { webAppManifest } from '@/lib/web-app-manifest'
import { noteGoogleRefusal } from '@/server/google-link-refusal'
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

  // One Google account per person at sign-in: the handlers run inside the
  // refusal wrapper (src/server/google-link-refusal.ts, tested there).
  it('the Auth.js route hands GET and POST to the handlers and returns their response', async () => {
    const got = new Response('get')
    const posted = new Response('post')
    mockHandlers.GET.mockResolvedValueOnce(got)
    mockHandlers.POST.mockResolvedValueOnce(posted)
    const get = new NextRequest('http://localhost/api/auth/session')
    const post = new NextRequest('http://localhost/api/auth/signout', { method: 'POST' })

    expect(await nextAuthRoute.GET(get)).toBe(got)
    expect(await nextAuthRoute.POST(post)).toBe(posted)
    expect(mockHandlers.GET).toHaveBeenCalledWith(get)
    expect(mockHandlers.POST).toHaveBeenCalledWith(post)
  })

  it('the Auth.js callback lands a refused Google link on /login', async () => {
    mockHandlers.GET.mockImplementationOnce(async () => {
      noteGoogleRefusal('sign-in')
      return Response.redirect('http://localhost/api/auth/error?error=Configuration')
    })
    const callback = new NextRequest('http://localhost/api/auth/callback/google')

    const response = await nextAuthRoute.GET(callback)

    expect(response.headers.get('location')).toBe('http://localhost/login')
  })
})
