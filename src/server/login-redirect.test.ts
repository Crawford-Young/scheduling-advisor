import { beforeEach, describe, expect, it, vi } from 'vitest'

const redirectMock = vi.fn((url: string): never => {
  throw new Error(`NEXT_REDIRECT:${url}`)
})
vi.mock('next/navigation', () => ({ redirect: (url: string) => redirectMock(url) }))

import { redirectToLoginAt } from './login-redirect'

function target(): string {
  return redirectMock.mock.calls[0]?.[0] as string
}

describe('redirectToLoginAt', () => {
  beforeEach(() => {
    redirectMock.mockClear()
  })

  it('sends the person to /login carrying their page as callbackUrl', () => {
    expect(() => redirectToLoginAt('/goals')).toThrow('NEXT_REDIRECT')
    expect(target()).toBe('/login?callbackUrl=%2Fgoals')
  })

  it('keeps the query', () => {
    expect(() => redirectToLoginAt('/calendar?view=week&date=2026-12-10')).toThrow()
    expect(new URL(target(), 'https://x.test').searchParams.get('callbackUrl')).toBe(
      '/calendar?view=week&date=2026-12-10',
    )
  })

  it.each(['//evil.test', 'https://evil.test', '//evil.test/calendar', '/\\evil.test'])(
    'refuses %s and falls back to bare /login',
    (evil) => {
      expect(() => redirectToLoginAt(evil)).toThrow()
      expect(target()).toBe('/login')
    },
  )

  it.each(['/login', '/login?callbackUrl=%2Fgoals', '/api/health'])(
    'does not loop or aim at a non-page: %s',
    (path) => {
      expect(() => redirectToLoginAt(path)).toThrow()
      expect(target()).toBe('/login')
    },
  )
})
