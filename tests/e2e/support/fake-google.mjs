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
//   POST /revoke                               200 (disconnect, account delete);
//                                              500 for FAKE_GOOGLE_REFUSED_TOKEN
//   GET  /                                     200 (Playwright's readiness probe)
// Anything else is a 404, so a new call the app makes fails loudly.
import http from 'node:http'
import { pathToFileURL } from 'node:url'

/** Revoking this token fails, so a spec can seed a grant Google does not end. */
export const FAKE_GOOGLE_REFUSED_TOKEN = 'e2e-refused-refresh-token'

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

const EVENTS_PATH = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/

/** Answers a revoke, whose token is in the form body. */
async function revoke(req, res) {
  let body = ''
  for await (const chunk of req) body += chunk
  const refused = new URLSearchParams(body).get('token') === FAKE_GOOGLE_REFUSED_TOKEN
  return refused ? json(res, 500, { error: 'server_error' }) : json(res, 200, {})
}

function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { ok: true })
  if (req.method === 'POST' && url.pathname === '/revoke') return revoke(req, res)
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
