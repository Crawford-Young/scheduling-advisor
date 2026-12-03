import { describe, it, expect } from 'vitest'
import { assertDisposableDatabaseUrl } from '../e2e/support/disposable-database.mjs'

/**
 * The signed-in e2e setup drops the `public` schema of whatever E2E_PG_URL
 * names. This guard is the only thing between a pasted production URL and
 * that DROP, so it must refuse anything that is not a local, e2e-named
 * database — and never echo the password while saying so.
 */
describe('assertDisposableDatabaseUrl', () => {
  it.each([
    'postgresql://postgres@localhost:5432/cybond_e2e',
    'postgresql://e2e:e2e@postgres:5432/e2e',
    'postgres://u:p@127.0.0.1:5591/e2e_ci',
    'postgresql://u:p@[::1]:5432/cybond_e2e',
    'postgresql://u:p@LOCALHOST/My_E2E_db',
  ])('accepts %s', (url) => {
    expect(() => assertDisposableDatabaseUrl(url)).not.toThrow()
  })

  it.each([
    ['a Neon host', 'postgresql://u:secret-pw@ep-x.neon.tech/cybond_e2e'],
    ['a local database not named for e2e', 'postgresql://u:secret-pw@localhost/neondb'],
    ['a database name only mentioning e2 and e', 'postgresql://u:secret-pw@localhost/e_2_e'],
    [
      'a host query parameter that re-points pg',
      'postgresql://u:secret-pw@localhost/e2e?host=db.example.com',
    ],
    ['a hostaddr query parameter', 'postgresql://u:secret-pw@localhost/e2e?hostaddr=10.0.0.5'],
    ['a socket URL with no host', 'postgresql:///e2e'],
    ['no database name', 'postgresql://u:secret-pw@localhost:5432/'],
    ['a non-Postgres scheme', 'https://u:secret-pw@localhost/e2e'],
    ['a malformed URL', 'not a url secret-pw'],
    ['an empty string', ''],
  ])('refuses %s, naming the rule but never the password', (_label, url) => {
    expect(() => assertDisposableDatabaseUrl(url)).toThrow(/E2E_PG_URL.*localhost.*e2e/)
    try {
      assertDisposableDatabaseUrl(url)
    } catch (error) {
      expect(String(error)).not.toContain('secret-pw')
    }
  })

  it('refuses an unset value', () => {
    expect(() => assertDisposableDatabaseUrl(undefined)).toThrow(/E2E_PG_URL/)
  })
})
