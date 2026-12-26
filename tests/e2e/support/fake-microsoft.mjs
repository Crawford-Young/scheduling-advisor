// Local stand-in for Microsoft's sign-in and Graph (cybond-specs#62), so an
// Outlook connect and import can run end to end without a real account. The app
// reaches it through E2E_MICROSOFT_API_ROOT (src/server/outlook/config.ts).
// Plain HTTP on loopback; the port comes from E2E_FAKE_MICROSOFT_PORT. It is
// written from Microsoft's documentation, not recorded from a real account:
// docs/agents/outlook-import.md lists what is still unconfirmed. Answers only
// what the import calls:
//   GET  /common/oauth2/v2.0/authorize           agrees at once: back to redirect_uri
//                                                (two cookies change who, or refuse)
//   POST /common/oauth2/v2.0/token               code (PKCE checked) and refresh
//   GET  /v1.0/me/calendars                      three calendars, over two pages
//   GET  /v1.0/me/calendars/:id/events           by type, by end or by iCalUId
//   GET  /v1.0/me/calendars/:id/events/:id       one event, or a series' changes
//   GET  /v1.0/me/calendars/:id/events/:id/instances
//   POST /v1.0/$batch                            GETs of the above
//   GET  /                                       200 (a readiness probe)
// Anything else is a 404, and a Graph call without a live token or without the
// Prefer header the import relies on is refused, so a new call fails loudly.
import { createHash, randomUUID } from 'node:crypto'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export const FAKE_MICROSOFT_CLIENT = { id: 'e2e-outlook-client', secret: 'e2e-outlook-secret' }
export const FAKE_MICROSOFT_ACCOUNT = {
  tid: '11111111-2222-4333-8444-555555555555',
  sub: 'e2e-outlook-subject',
  email: 'e2e-outlook@example.test',
}
/** The account the browser is signed in to at Microsoft: the ID token's `sub`. */
export const FAKE_MICROSOFT_ACCOUNT_COOKIE = 'fake-microsoft-account'
/** Makes the consent page send the person back without a code: a key of REFUSALS. */
export const FAKE_MICROSOFT_REFUSAL_COOKIE = 'fake-microsoft-refusal'
const REFUSALS = {
  cancelled: {
    error: 'access_denied',
    error_description: 'AADSTS65004: User declined to consent to access the app.',
  },
  'admin-approval': {
    error: 'access_denied',
    error_description: 'AADSTS90094: An administrator needs to approve this app.',
  },
}
export const FAKE_OUTLOOK_PRIMARY = { id: 'AAMkPrimary=', name: 'Calendar', hexColor: '#0078d4' }
export const FAKE_OUTLOOK_TEAM = { id: 'AAMkTeam=', name: 'Team', hexColor: '' }
export const FAKE_OUTLOOK_READER = { id: 'AAMkHolidays=', name: 'Holidays', hexColor: '#107c10' }

/** The Team calendar: a one-off, and a weekly series with one moved and one deleted week. */
export const FAKE_OUTLOOK_ONE_OFF = { id: 'AAMkOneOff=', subject: 'Outlook import planning' }
export const FAKE_OUTLOOK_SERIES = { id: 'AAMkSeries=', subject: 'Outlook import standup' }

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS
/** 09:00 in Kolkata, which keeps one offset all year. */
const SERIES_START_MS = 3.5 * HOUR_MS
const CANCELLED_WEEK = 1
const MOVED_WEEK = 2
const TOKEN_SECONDS = 3600
const MONDAY = 1
const DAYS_IN_WEEK = 7

const CALENDARS = [
  { ...FAKE_OUTLOOK_PRIMARY, canEdit: true, isDefaultCalendar: true },
  { ...FAKE_OUTLOOK_TEAM, canEdit: true, isDefaultCalendar: false },
  { ...FAKE_OUTLOOK_READER, canEdit: false, isDefaultCalendar: false },
]

/** The first Monday after today (UTC), at midnight. */
export function fakeSeriesMonday(now = new Date()) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const ahead = (MONDAY - now.getUTCDay() + DAYS_IN_WEEK) % DAYS_IN_WEEK || DAYS_IN_WEEK
  return midnight + ahead * DAY_MS
}

const isoDate = (at) => new Date(at).toISOString().slice(0, 10)
const graphTime = (at) => ({
  dateTime: new Date(at).toISOString().replace('Z', '0000'),
  timeZone: 'UTC',
})

function event(fields, start) {
  return {
    '@odata.etag': `W/"${fields.id}"`,
    changeKey: fields.id,
    isAllDay: false,
    isCancelled: false,
    sensitivity: 'normal',
    bodyPreview: '',
    location: { displayName: '' },
    originalStart: null,
    originalStartTimeZone: 'India Standard Time',
    recurrence: null,
    start: graphTime(start),
    end: graphTime(start + HOUR_MS),
    ...fields,
  }
}

function occurrence(monday, week) {
  const original = monday + week * WEEK_MS + SERIES_START_MS
  const moved = week === MOVED_WEEK
  return event(
    {
      ...FAKE_OUTLOOK_SERIES,
      id: `AAMkSeriesWeek${week}=`,
      iCalUId: 'e2e-series-uid',
      type: moved ? 'exception' : 'occurrence',
      originalStart: new Date(original).toISOString(),
    },
    original + (moved ? HOUR_MS : 0),
  )
}

/** The Team calendar's events, computed per request. */
function teamEvents() {
  const monday = fakeSeriesMonday()
  return [
    event(
      { ...FAKE_OUTLOOK_ONE_OFF, iCalUId: 'e2e-one-off-uid', type: 'singleInstance' },
      monday + 12 * HOUR_MS,
    ),
    event(
      {
        ...FAKE_OUTLOOK_SERIES,
        iCalUId: 'e2e-series-uid',
        type: 'seriesMaster',
        recurrence: {
          pattern: {
            type: 'weekly',
            interval: 1,
            month: 0,
            dayOfMonth: 0,
            daysOfWeek: ['monday'],
            firstDayOfWeek: 'sunday',
            index: 'first',
          },
          range: {
            type: 'noEnd',
            startDate: isoDate(monday),
            endDate: '0001-01-01',
            recurrenceTimeZone: 'India Standard Time',
            numberOfOccurrences: 0,
          },
        },
      },
      monday + SERIES_START_MS,
    ),
  ]
}

const graphError = (status, code) => ({ status, body: { error: { code, message: code } } })

function listEvents(filter) {
  const events = teamEvents()
  if (filter === "type eq 'seriesMaster'") {
    return events.filter(({ type }) => type === 'seriesMaster')
  }
  const from = /^end\/dateTime ge '([^']+)'$/.exec(filter ?? '')
  if (from) return events.filter(({ end }) => Date.parse(`${end.dateTime}Z`) >= Date.parse(from[1]))
  const uids = [...(filter ?? '').matchAll(/iCalUId eq '([^']*)'/g)].map((match) => match[1])
  return uids.length > 0 ? events.filter(({ iCalUId }) => uids.includes(iCalUId)) : null
}

function readEvent(eventId, instances, params) {
  const monday = fakeSeriesMonday()
  const held = teamEvents().find(({ id }) => id === eventId)
  if (!held) return graphError(404, 'ErrorItemNotFound')
  if (instances) {
    const [from, to] = ['startDateTime', 'endDateTime'].map((key) => Date.parse(params.get(key)))
    const weeks = Math.max(0, Math.ceil((to - monday) / WEEK_MS))
    const value = Array.from({ length: weeks }, (_, week) => week)
      .filter((week) => week !== CANCELLED_WEEK)
      .map((week) => occurrence(monday, week))
      .filter(({ start }) => {
        const at = Date.parse(`${start.dateTime}Z`)
        return at >= from && at < to
      })
    return { status: 200, body: { value } }
  }
  if (!params.get('$expand')?.startsWith('exceptionOccurrences(')) {
    return { status: 200, body: held }
  }
  const gone = isoDate(monday + CANCELLED_WEEK * WEEK_MS)
  return {
    status: 200,
    body: {
      id: eventId,
      cancelledOccurrences: [`OID.${eventId}.${gone}`],
      exceptionOccurrences: [occurrence(monday, MOVED_WEEK)],
    },
  }
}

const EVENTS_PATH = /^me\/calendars\/([^/]+)\/events(?:\/([^/]+)(\/instances)?)?$/

/** One Graph GET, direct or inside a batch. `path` has no version prefix. */
function graphGet(path, prefer, base) {
  const url = new URL(path, 'http://127.0.0.1/')
  const params = url.searchParams
  if (!/IdType="ImmutableId"/.test(prefer) || !/outlook\.timezone="UTC"/.test(prefer)) {
    return graphError(400, 'ErrorInvalidRequest')
  }
  if (url.pathname === '/me/calendars') {
    const second = params.has('$skip')
    return {
      status: 200,
      body: second
        ? { value: CALENDARS.slice(2) }
        : { value: CALENDARS.slice(0, 2), '@odata.nextLink': `${base}me/calendars?$skip=2` },
    }
  }
  const match = EVENTS_PATH.exec(url.pathname.slice(1))
  if (!match) return graphError(404, 'UnknownPath')
  const calendarId = decodeURIComponent(match[1])
  if (!CALENDARS.some(({ id }) => id === calendarId)) return graphError(404, 'ErrorItemNotFound')
  if (match[2]) return readEvent(decodeURIComponent(match[2]), Boolean(match[3]), params)
  const value = listEvents(params.get('$filter'))
  if (value === null) return graphError(400, 'ErrorInvalidRequest')
  return { status: 200, body: { value: calendarId === FAKE_OUTLOOK_TEAM.id ? value : [] } }
}

async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}

const cookieOf = (req, name) =>
  new RegExp(`(?:^|; )${name}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1]

const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A fake Microsoft with its own codes and tokens, not yet listening. */
export function createFakeMicrosoft() {
  const codes = new Map()
  const refreshTokens = new Set()
  const accessTokens = new Set()

  function authorize(req, params) {
    const code = randomUUID()
    const [redirectUri, state] = [params.get('redirect_uri'), params.get('state')]
    const back = new URL(redirectUri)
    const refusal = REFUSALS[cookieOf(req, FAKE_MICROSOFT_REFUSAL_COOKIE)]
    if (refusal) {
      back.search = new URLSearchParams({ ...refusal, state }).toString()
      return back.href
    }
    codes.set(code, {
      redirectUri,
      challenge: params.get('code_challenge'),
      nonce: params.get('nonce'),
      scope: params.get('scope'),
      sub: cookieOf(req, FAKE_MICROSOFT_ACCOUNT_COOKIE) ?? FAKE_MICROSOFT_ACCOUNT.sub,
    })
    back.search = new URLSearchParams({ code, state }).toString()
    return back.href
  }

  function issue({ scope, nonce, sub }) {
    const [access, refresh] = [`access-${randomUUID()}`, `refresh-${randomUUID()}`]
    accessTokens.add(access)
    refreshTokens.add(refresh)
    const { tid, email } = FAKE_MICROSOFT_ACCOUNT
    const claims = {
      aud: FAKE_MICROSOFT_CLIENT.id,
      iss: `https://login.microsoftonline.com/${tid}/v2.0`,
      exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS,
      nonce,
      tid,
      sub,
      email,
    }
    return {
      status: 200,
      body: {
        token_type: 'Bearer',
        access_token: access,
        refresh_token: refresh,
        expires_in: TOKEN_SECONDS,
        scope: scope.replace('offline_access', '').trim(),
        ...(nonce && { id_token: `${segment({ alg: 'RS256' })}.${segment(claims)}.unsigned` }),
      },
    }
  }

  function token(form) {
    const refused = (error) => ({ status: 400, body: { error, error_description: error } })
    if (
      form.get('client_id') !== FAKE_MICROSOFT_CLIENT.id ||
      form.get('client_secret') !== FAKE_MICROSOFT_CLIENT.secret
    ) {
      return { status: 401, body: { error: 'invalid_client', error_description: 'AADSTS7000215' } }
    }
    if (form.get('grant_type') === 'refresh_token') {
      // Each refresh token is good once, so an app that keeps the old one is caught.
      return refreshTokens.delete(form.get('refresh_token'))
        ? issue({ scope: form.get('scope') })
        : refused('invalid_grant')
    }
    const held = codes.get(form.get('code'))
    codes.delete(form.get('code'))
    const challenge = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url')
    return held && held.challenge === challenge && held.redirectUri === form.get('redirect_uri')
      ? issue(held)
      : refused('invalid_grant')
  }

  function graph(req, url, body) {
    if (!accessTokens.has(req.headers.authorization?.replace('Bearer ', ''))) {
      return graphError(401, 'InvalidAuthenticationToken')
    }
    const base = `http://${req.headers.host}/v1.0/`
    const path = url.pathname.slice('/v1.0'.length)
    if (req.method === 'GET') return graphGet(path + url.search, req.headers.prefer ?? '', base)
    if (req.method !== 'POST' || path !== '/$batch') return graphError(404, 'UnknownPath')
    const responses = JSON.parse(body).requests.map(({ id, url: inner, headers }) => ({
      id,
      ...graphGet(inner, headers?.prefer ?? '', base),
    }))
    // Graph answers a batch in any order.
    return { status: 200, body: { responses: responses.reverse() } }
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const body = await bodyOf(req)
    if (req.method === 'GET' && url.pathname === '/common/oauth2/v2.0/authorize') {
      res.writeHead(302, { location: authorize(req, url.searchParams) })
      return res.end()
    }
    let answer = graphError(404, 'UnknownPath')
    if (req.method === 'GET' && url.pathname === '/') answer = { status: 200, body: { ok: true } }
    if (req.method === 'POST' && url.pathname === '/common/oauth2/v2.0/token') {
      answer = token(new URLSearchParams(body))
    }
    if (url.pathname.startsWith('/v1.0/')) answer = graph(req, url, body)
    res.writeHead(answer.status, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(answer.body))
  })
}

// Started only when run as a script, so a spec can import the data above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.E2E_FAKE_MICROSOFT_PORT)
  if (!Number.isInteger(port) || port <= 0) {
    process.stderr.write('fake-microsoft: E2E_FAKE_MICROSOFT_PORT must be set to a port number\n')
    process.exit(1)
  }
  createFakeMicrosoft().listen(port, '127.0.0.1', () => {
    process.stdout.write(`fake-microsoft listening on http://127.0.0.1:${port}\n`)
  })
}
