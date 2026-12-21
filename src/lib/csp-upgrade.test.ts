import { describe, expect, it } from 'vitest'
import { shouldUpgradeInsecureRequests } from './csp-upgrade'

describe('shouldUpgradeInsecureRequests', () => {
  it.each([
    ['https://example.test', true],
    ['https://example.test/path', true],
    ['HTTPS://EXAMPLE.TEST', true],
    ['http://localhost:3000', false],
    ['http://127.0.0.1:3000/', false],
    ['HTTP://LOCALHOST:3000', false],
    [undefined, true],
    ['', true],
    ['   ', true],
    ['not a url', true],
    ['localhost:3000', true],
    ['ftp://example.test', true],
  ])('for app URL %j returns %s', (appUrl, expected) => {
    expect(shouldUpgradeInsecureRequests(appUrl)).toBe(expected)
  })
})
