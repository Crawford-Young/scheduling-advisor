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
    'postgres://u:p@127.0.0.1:5432/e2e_ci',
    'postgresql://u:p@localhost/e2e',
    'postgresql://u:p@[::1]:5432/cybond_e2e',
    'postgresql://u:p@LOCALHOST/My_E2E_db',
  ])('accepts %s', (url) => {
    expect(() => assertDisposableDatabaseUrl(url, {})).not.toThrow()
  })

  it.each([
    ['a Neon host', 'postgresql://u:secret-pw@ep-x.neon.tech/cybond_e2e'],
    ['a local database not named for e2e', 'postgresql://u:secret-pw@localhost/neondb'],
    ['a database name only mentioning e2 and e', 'postgresql://u:secret-pw@localhost/e_2_e'],
    [
      'a host query parameter that re-points pg',
      'postgresql://u:secret-pw@localhost/e2e?host=db.example.com',
    ],
    [
      'a port query parameter that overrides the URL port',
      'postgresql://u:secret-pw@localhost:5432/e2e?port=6543',
    ],
    ['a hostaddr query parameter', 'postgresql://u:secret-pw@localhost/e2e?hostaddr=10.0.0.5'],
    ['a socket URL with no host', 'postgresql:///e2e'],
    ['no database name', 'postgresql://u:secret-pw@localhost:5432/'],
    ['a non-Postgres scheme', 'https://u:secret-pw@localhost/e2e'],
    ['a malformed URL', 'not a url secret-pw'],
    ['an empty string', ''],
  ])('refuses %s, naming the rule but never the password', (_label, url) => {
    expect(() => assertDisposableDatabaseUrl(url, {})).toThrow(/E2E_PG_URL.*localhost.*e2e/)
    try {
      assertDisposableDatabaseUrl(url)
    } catch (error) {
      expect(String(error)).not.toContain('secret-pw')
    }
  })

  it('accepts the CI service host only when CI is set', () => {
    const url = 'postgresql://e2e:e2e@postgres:5432/e2e'
    expect(() => assertDisposableDatabaseUrl(url, { CI: 'true' })).not.toThrow()
    expect(() => assertDisposableDatabaseUrl(url, {})).toThrow(/E2E_PG_URL.*postgres/)
    expect(() => assertDisposableDatabaseUrl(url, { CI: 'false' })).toThrow(/E2E_PG_URL/)
  })

  it('refuses a non-default port unless it is explicitly allowed', () => {
    const url = 'postgres://u:secret-pw@127.0.0.1:5591/e2e_ci'
    expect(() => assertDisposableDatabaseUrl(url, {})).toThrow(/E2E_PG_URL.*port "5591"/)
    expect(() => assertDisposableDatabaseUrl(url, { E2E_PG_ALLOW_PORT: '5591' })).not.toThrow()
    expect(() => assertDisposableDatabaseUrl(url, { E2E_PG_ALLOW_PORT: '5592' })).toThrow(
      /E2E_PG_URL/,
    )
    try {
      assertDisposableDatabaseUrl(url, {})
    } catch (error) {
      expect(String(error)).not.toContain('secret-pw')
    }
  })

  it('reads the port pg falls back to (PGPORT) when the URL has none', () => {
    const url = 'postgres://e2e:e2e@localhost/e2e'
    expect(() => assertDisposableDatabaseUrl(url, { PGPORT: '6543' })).toThrow(
      /E2E_PG_URL.*port "6543"/,
    )
    expect(() =>
      assertDisposableDatabaseUrl(url, { PGPORT: '6543', E2E_PG_ALLOW_PORT: '6543' }),
    ).not.toThrow()
    expect(() => assertDisposableDatabaseUrl(url, { PGPORT: '5432' })).not.toThrow()
  })

  it.each([
    ['an embedded NUL', 'postgres://e2e:e2e@localhost:5432/prod%00x.e2e%00y'],
    ['a dot', 'postgres://e2e:e2e@localhost:5432/prod.e2e'],
    ['a space', 'postgres://e2e:e2e@localhost:5432/prod%20e2e'],
  ])('refuses a database name with %s', (_label, url) => {
    expect(() => assertDisposableDatabaseUrl(url, {})).toThrow(/E2E_PG_URL.*database name/)
  })

  it('refuses an unset value', () => {
    expect(() => assertDisposableDatabaseUrl(undefined)).toThrow(/E2E_PG_URL/)
  })
})
