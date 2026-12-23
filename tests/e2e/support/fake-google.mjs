// Local stand-in for the Google Calendar API (cybond-specs#44), so the import
// picker, "Sync now" and disconnect run end to end in signed-in e2e. The dev
// server reaches it through E2E_GOOGLE_API_ROOT (src/server/services/impl/
// google-api-root.ts), set by playwright.config.ts in signed-in mode only.
// Plain HTTP on loopback; playwright.config.ts passes the port (no default
// here: e2e-config.ts owns it). Answers only what the import reads:
//   GET  /calendar/v3/users/me/calendarList    three calendars, one page, each with
//                                              its colour (#674)
//   GET  /calendar/v3/calendars/:id/events     the Team calendar's one-offs;
//                                              with a syncToken, no changes
//   GET  /authorize                            agrees at once: back to redirect_uri;
//                                              with the "ask" cookie, a page to agree on
//   POST /token                                code (PKCE checked) and refresh
//   POST /revoke                               200 (disconnect), or 503 for one token
//   GET  /                                     200 (Playwright's readiness probe)
// Anything else is a 404, so a new call the app makes fails loudly.
import { createHash, randomUUID } from 'node:crypto'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export const FAKE_GOOGLE_PRIMARY = {
  id: 'e2e-import@example.test',
  summary: 'E2E Import',
  backgroundColor: '#4986e7',
}
export const FAKE_GOOGLE_TEAM = {
  id: 'e2e-team@group.calendar.google.com',
  summary: 'Team',
  // Upper case, as Google may send it: the app stores and paints it lower-cased.
  backgroundColor: '#0B8043',
}
export const FAKE_GOOGLE_READER = {
  id: 'e2e-holidays@group.v.calendar.google.com',
  summary: 'Holidays',
  backgroundColor: '#16a765',
}

/**
 * The Team calendar's one-off events: tomorrow (UTC), at these hours, an hour
 * long. Titles share a prefix so a spec can read them back.
 */
export const FAKE_GOOGLE_TEAM_EVENTS = [
  { id: 'e2eteamplan01', summary: 'Team import planning', hourUtc: 9 },
  { id: 'e2eteamsync02', summary: 'Team import sync', hourUtc: 11 },
  { id: 'e2eteamretro3', summary: 'Team import retro', hourUtc: 15 },
]
export const FAKE_GOOGLE_TEAM_PREFIX = 'Team import'

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const SYNC_TOKEN = 'e2e-sync-token'

/** The browser cookie naming the Google account that is signed in, as Google's own does. */
export const FAKE_GOOGLE_ACCOUNT_COOKIE = 'fake-google-account'
/** Google refuses this refresh token: the person took Cybond's access away. */
export const FAKE_GOOGLE_REVOKED_TOKEN = 'e2e-revoked-refresh-token'
/** An account with this in its name has an address Google has not verified. */
export const FAKE_GOOGLE_UNVERIFIED_MARK = 'unverified'
/** Google cannot end this grant right now. */
export const FAKE_GOOGLE_KEPT_TOKEN = 'e2e-kept-refresh-token'
/** Set to anything, the consent page waits for its "Allow" link to be pressed. */
export const FAKE_GOOGLE_ASK_COOKIE = 'fake-google-ask'
const DEFAULT_ACCOUNT = 'e2e-google-account'
const TOKEN_SECONDS = 3600

const CALENDAR_LIST = [
  { ...FAKE_GOOGLE_PRIMARY, accessRole: 'owner', primary: true, timeZone: 'UTC' },
  { ...FAKE_GOOGLE_TEAM, accessRole: 'writer', timeZone: 'UTC' },
  { ...FAKE_GOOGLE_READER, accessRole: 'reader', timeZone: 'UTC' },
]

/** Tomorrow's events at 00:00 UTC + their hour, computed per request. */
function teamEvents() {
  const today = new Date()
  const tomorrow =
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) + DAY_MS
  return FAKE_GOOGLE_TEAM_EVENTS.map(({ id, summary, hourUtc }) => {
    const start = new Date(tomorrow + hourUtc * HOUR_MS)
    return {
      kind: 'calendar#event',
      id,
      status: 'confirmed',
      summary,
      updated: today.toISOString(),
      start: { dateTime: start.toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(start.getTime() + HOUR_MS).toISOString(), timeZone: 'UTC' },
    }
  })
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}

/** Codes handed out and not yet spent, each with what its consent asked for. */
const codes = new Map()

function authorize(req, res, params) {
  const cookie = new RegExp(`${FAKE_GOOGLE_ACCOUNT_COOKIE}=([^;]+)`).exec(req.headers.cookie ?? '')
  const code = randomUUID()
  codes.set(code, {
    account: cookie?.[1] ?? DEFAULT_ACCOUNT,
    challenge: params.get('code_challenge'),
    clientId: params.get('client_id'),
    nonce: params.get('nonce'),
    redirectUri: params.get('redirect_uri'),
    scope: params.get('scope'),
  })
  const back = new URL(params.get('redirect_uri'))
  back.search = new URLSearchParams({ code, state: params.get('state') }).toString()
  if (req.headers.cookie?.includes(`${FAKE_GOOGLE_ASK_COOKIE}=`)) {
    const href = back.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(`<!doctype html><title>Fake Google</title><a href="${href}">Allow</a>`)
  }
  res.writeHead(302, { location: back.href })
  res.end()
}

/** The address of a fake Google account. */
export const fakeGoogleEmailOf = (account) => `${account}@example.test`

const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

function token(res, form) {
  const answer = {
    token_type: 'Bearer',
    access_token: `access-${randomUUID()}`,
    expires_in: TOKEN_SECONDS,
  }
  if (form.get('grant_type') === 'refresh_token') {
    return form.get('refresh_token') === FAKE_GOOGLE_REVOKED_TOKEN
      ? json(res, 400, { error: 'invalid_grant' })
      : json(res, 200, answer)
  }
  const held = codes.get(form.get('code'))
  codes.delete(form.get('code'))
  const challenge = createHash('sha256')
    .update(form.get('code_verifier') ?? '')
    .digest('base64url')
  if (held?.challenge !== challenge || held.redirectUri !== form.get('redirect_uri')) {
    return json(res, 400, { error: 'invalid_grant' })
  }
  const claims = {
    aud: held.clientId,
    iss: 'https://accounts.google.com',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS,
    nonce: held.nonce,
    sub: held.account,
    email: fakeGoogleEmailOf(held.account),
    email_verified: !held.account.includes(FAKE_GOOGLE_UNVERIFIED_MARK),
    name: 'Robin Example',
  }
  return json(res, 200, {
    ...answer,
    refresh_token: `refresh-${randomUUID()}`,
    scope: held.scope,
    id_token: `${segment({ alg: 'RS256' })}.${segment(claims)}.unsigned`,
  })
}

const EVENTS_PATH = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { ok: true })
  if (req.method === 'GET' && url.pathname === '/authorize') {
    return authorize(req, res, url.searchParams)
  }
  if (req.method === 'POST' && url.pathname === '/token') {
    return token(res, new URLSearchParams(await bodyOf(req)))
  }
  if (req.method === 'POST' && url.pathname === '/revoke') {
    const kept = new URLSearchParams(await bodyOf(req)).get('token') === FAKE_GOOGLE_KEPT_TOKEN
    return kept ? json(res, 503, { error: 'backend_error' }) : json(res, 200, {})
  }
  if (req.method === 'GET' && url.pathname === '/calendar/v3/users/me/calendarList') {
    return json(res, 200, { kind: 'calendar#calendarList', items: CALENDAR_LIST })
  }
  const events = req.method === 'GET' ? EVENTS_PATH.exec(url.pathname) : null
  if (events) {
    const calendarId = decodeURIComponent(events[1] ?? '')
    const full = !url.searchParams.has('syncToken')
    const items = full && calendarId === FAKE_GOOGLE_TEAM.id ? teamEvents() : []
    return json(res, 200, { kind: 'calendar#events', items, nextSyncToken: SYNC_TOKEN })
  }
  return json(res, 404, { error: { code: 404, message: 'fake-google: not served' } })
}

// Started only when run as a script, so a spec can import the data above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.E2E_FAKE_GOOGLE_PORT)
  if (!Number.isInteger(port) || port <= 0) {
    process.stderr.write('fake-google: E2E_FAKE_GOOGLE_PORT must be set to a port number\n')
    process.exit(1)
  }
  http.createServer(handle).listen(port, '127.0.0.1', () => {
    process.stdout.write(`fake-google listening on http://127.0.0.1:${port}\n`)
  })
}
