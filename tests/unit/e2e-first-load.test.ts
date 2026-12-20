import { describe, it, expect } from 'vitest'
import type { Response } from '@playwright/test'
import { assertRefreshBodyLanded, isFirstLoadRefresh } from '../e2e/support/first-load'

interface FakeOptions {
  readonly method?: string
  readonly resourceType?: string
  readonly headers?: Record<string, string>
  readonly url?: string
  readonly ok?: boolean
}

function fakeResponse(options: FakeOptions = {}): Response {
  const request = {
    method: () => options.method ?? 'GET',
    resourceType: () => options.resourceType ?? 'fetch',
    headers: () => options.headers ?? {},
  }
  return {
    request: () => request,
    url: () => options.url ?? 'http://localhost:3000/calendar?view=week&date=2027-11-07',
    ok: () => options.ok ?? true,
  } as unknown as Response
}

const CALENDAR = { origin: 'http://localhost:3000', pathname: '/calendar' }

describe('isFirstLoadRefresh', () => {
  it('accepts the page fetching its own address', () => {
    expect(isFirstLoadRefresh(fakeResponse(), CALENDAR)).toBe(true)
  })

  it.each([
    ['a navigation document', { resourceType: 'document' }],
    ['a server action', { method: 'POST' }],
    ['a prefetch', { headers: { 'next-router-prefetch': '1' } }],
    ['another path', { url: 'http://localhost:3000/events' }],
    ['another origin', { url: 'http://example.com/calendar' }],
    ['a failed status', { ok: false }],
  ])('refuses %s', (_name, options) => {
    expect(isFirstLoadRefresh(fakeResponse(options), CALENDAR)).toBe(false)
  })
})

describe('assertRefreshBodyLanded', () => {
  it('passes when the body was read to the end', () => {
    expect(() => assertRefreshBodyLanded(null, '/calendar')).not.toThrow()
  })

  it('throws naming the page and the failure when the body failed', () => {
    expect(() => assertRefreshBodyLanded(new Error('net::ERR_ABORTED'), '/calendar')).toThrow(
      /first-load refresh of \/calendar failed.*net::ERR_ABORTED/,
    )
  })
})
