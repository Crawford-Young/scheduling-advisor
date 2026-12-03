// Guard for E2E_PG_URL: the signed-in setup drops the `public` schema of the
// database it names, so refuse anything but a local, e2e-named database before
// any connection is made. Plain .mjs so the Node helper servers (neon-shim.mjs)
// and the TypeScript setup share this one implementation.

/** Hosts a disposable database may live on: loopback, or CI's service name. */
export const DISPOSABLE_DATABASE_HOSTS = ['localhost', '127.0.0.1', '::1', 'postgres']
/** The database name must contain this, case-insensitively. */
export const DISPOSABLE_DATABASE_MARKER = 'e2e'

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:'])
// Query parameters node-postgres reads as the server address, overriding the
// URL's own host.
const HOST_OVERRIDE_PARAMS = ['host', 'hostaddr']

const RULE =
  `E2E_PG_URL must name a disposable Postgres database (it is wiped on every run): ` +
  `a postgres:// URL whose host is one of ${DISPOSABLE_DATABASE_HOSTS.join(', ')} ` +
  `and whose database name contains "${DISPOSABLE_DATABASE_MARKER}"`

/**
 * Throws unless `url` names a local database whose name contains "e2e". The
 * message names the rule and, at most, the host and database name: never the
 * URL itself, so a password in it is never printed.
 *
 * @param {string | undefined} url
 * @returns {void}
 */
export function assertDisposableDatabaseUrl(url) {
  if (!url) throw new Error(`${RULE}; it is not set.`)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${RULE}; the value is not a valid URL.`)
  }
  if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`${RULE}; the scheme is not postgres:// or postgresql://.`)
  }
  if (HOST_OVERRIDE_PARAMS.some((param) => parsed.searchParams.has(param))) {
    throw new Error(`${RULE}; a host or hostaddr query parameter is not allowed.`)
  }
  let host
  let database
  try {
    // Decoded the way node-postgres decodes them, so the check sees what pg connects to.
    host = decodeURIComponent(parsed.hostname.replace(/^\[(.+)\]$/, '$1')).toLowerCase()
    database = decodeURI(parsed.pathname.slice(1))
  } catch {
    throw new Error(`${RULE}; the host or database name is not valid percent-encoding.`)
  }
  if (!DISPOSABLE_DATABASE_HOSTS.includes(host)) {
    throw new Error(`${RULE}; got host "${host}".`)
  }
  if (!database.toLowerCase().includes(DISPOSABLE_DATABASE_MARKER)) {
    throw new Error(`${RULE}; got database "${database}".`)
  }
}
