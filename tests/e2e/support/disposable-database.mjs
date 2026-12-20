// Guard for E2E_PG_URL: the signed-in setup drops the `public` schema of the
// database it names, so refuse anything but a local, e2e-named database before
// any connection is made. Plain .mjs so the Node helper servers (neon-shim.mjs)
// and the TypeScript setup share this one implementation.

/** Hosts a disposable database may live on: loopback anywhere, plus CI's service name in CI. */
export const DISPOSABLE_DATABASE_HOSTS = ['localhost', '127.0.0.1', '::1', 'postgres']
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1']
const CI_ONLY_HOST = 'postgres'
/** Postgres' default port, which is also the CI service's. */
const DEFAULT_POSTGRES_PORT = '5432'
/** The database name must contain this, case-insensitively. */
export const DISPOSABLE_DATABASE_MARKER = 'e2e'

/** Characters a database name may use; anything else (a NUL, a dot, a space) is refused. */
const DATABASE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:'])
// Query parameters node-postgres reads as the server address, overriding the
// URL's own host or port.
const HOST_OVERRIDE_PARAMS = ['host', 'hostaddr', 'port']

const RULE =
  `E2E_PG_URL must name a disposable Postgres database (it is wiped on every run): ` +
  `a postgres:// URL whose host is one of ${DISPOSABLE_DATABASE_HOSTS.join(', ')} ` +
  `(\`postgres\` only in CI), on port ${DEFAULT_POSTGRES_PORT} (another port needs ` +
  `E2E_PG_ALLOW_PORT=<port>; a URL with no port uses PGPORT, else ${DEFAULT_POSTGRES_PORT}), ` +
  `and whose database name uses only letters, digits, _ and - and contains ` +
  `"${DISPOSABLE_DATABASE_MARKER}"`

/**
 * Throws unless `url` names a local database whose name contains "e2e". The
 * message names the rule and, at most, the host and database name: never the
 * URL itself, so a password in it is never printed.
 *
 * @param {string | undefined} url
 * @param {Record<string, string | undefined>} [env] where CI, PGPORT and E2E_PG_ALLOW_PORT are read
 * @returns {void}
 */
export function assertDisposableDatabaseUrl(url, env = process.env) {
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
    throw new Error(`${RULE}; a host, hostaddr or port query parameter is not allowed.`)
  }
  let host
  let database
  try {
    // Decoded so the check sees the name pg uses; where pg-connection-string re-encodes a URL
    // (a space or a malformed %), pg's host or name differs and the connection fails.
    host = decodeURIComponent(parsed.hostname.replace(/^\[(.+)\]$/, '$1')).toLowerCase()
    database = decodeURI(parsed.pathname.slice(1))
  } catch {
    throw new Error(`${RULE}; the host or database name is not valid percent-encoding.`)
  }
  const hostAllowed = LOOPBACK_HOSTS.includes(host) || (host === CI_ONLY_HOST && env.CI === 'true')
  if (!hostAllowed) {
    throw new Error(`${RULE}; got host "${host}".`)
  }
  // With no port in the URL, node-postgres connects to PGPORT, so the guard checks that.
  const port = parsed.port || env.PGPORT || DEFAULT_POSTGRES_PORT
  if (port !== DEFAULT_POSTGRES_PORT && port !== env.E2E_PG_ALLOW_PORT) {
    throw new Error(`${RULE}; got port "${port}".`)
  }
  if (!DATABASE_NAME_PATTERN.test(database)) {
    throw new Error(`${RULE}; the database name has a character outside A-Z, a-z, 0-9, _ and -.`)
  }
  if (!database.toLowerCase().includes(DISPOSABLE_DATABASE_MARKER)) {
    throw new Error(`${RULE}; got database "${database}".`)
  }
}
