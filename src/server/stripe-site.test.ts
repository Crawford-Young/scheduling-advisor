// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ NEXT_PUBLIC_APP_URL: '' as string | undefined }))
vi.mock('@/env', () => ({ env }))

import { isThisSite, siteMarker } from '@/server/stripe-site'

beforeEach(() => {
  env.NEXT_PUBLIC_APP_URL = 'https://app.example.com/start?x=1'
})

describe('the site marker', () => {
  it('is the origin of this deployment', () => {
    expect(siteMarker()).toBe('https://app.example.com')
    expect(isThisSite(siteMarker())).toBe(true)
  })

  it.each([
    'https://app.example.com/',
    'https://APP.example.com',
    'https://app.example.com:443/tokens',
  ])('matches the same origin written as %s', (marker) => {
    expect(isThisSite(marker)).toBe(true)
  })

  it.each([
    undefined,
    null,
    '',
    'app.example.com',
    'http://app.example.com',
    'https://app.example.com:3000',
    'https://example.com',
    'https://app.example.com.evil.test',
  ])('does not match %j', (marker) => {
    expect(isThisSite(marker)).toBe(false)
  })

  // The origin of an address that is not of the web is the text "null" for all of them.
  it.each([undefined, '', 'nowhere', 'app:here'])(
    'with the address %j there is none',
    (address) => {
      env.NEXT_PUBLIC_APP_URL = address
      expect(siteMarker()).toBeNull()
      for (const marker of [undefined, null, '', 'null', 'app:here', 'https://app.example.com']) {
        expect(isThisSite(marker)).toBe(false)
      }
    },
  )
})
