import { NextResponse, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { env } from '@/env'
import { CONNECT_PARAM, type GoogleConnectRefusal } from '@/lib/connections'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import { exchangeGoogleCode } from '@/server/connections/google-oauth'
import { getConnection, saveConnection } from '@/server/connections/store'

// GET /api/connect/google/callback (cybond-specs#63): where Google sends the
// browser back after a calendar consent. The answer counts only against the
// signed cookie the same person's connect wrote, which every redirect from here
// clears. The proxy answers a signed-out request before it gets here, and that
// cookie expires on its own; the 401 below clears it when only the proxy saw a
// session. It connects a calendar and never signs anyone in.

const PROVIDER = 'google'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_SEE_OTHER = 303

function cleared(response: NextResponse): NextResponse {
  response.cookies.set(COOKIE, '', { ...CONNECT_COOKIE_OPTIONS, maxAge: 0 })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

/** Absolute on our own origin, so a path can never name another host. */
const backTo = (path: string): NextResponse =>
  cleared(NextResponse.redirect(new URL(path, env.NEXT_PUBLIC_APP_URL), HTTP_SEE_OTHER))

const refuse = (reason: GoogleConnectRefusal): NextResponse =>
  backTo(`/settings?${CONNECT_PARAM}=${reason}#integrations`)

export async function GET(request: NextRequest): Promise<NextResponse> {
  const userId = (await auth())?.user?.id
  if (!userId) {
    return cleared(NextResponse.json({ error: 'Unauthorized' }, { status: HTTP_UNAUTHORIZED }))
  }
  if ((await checkRateLimit(userId)) === 'limited') return refuse('failed')

  const now = new Date()
  const params = request.nextUrl.searchParams
  const ticket = openConnect(request.cookies.get(COOKIE)?.value, {
    provider: PROVIDER,
    key: connectKey(env.AUTH_SECRET, PROVIDER),
    nowSeconds: Math.floor(now.getTime() / MS_PER_SECOND),
    userId,
    state: params.get('state'),
  })
  if (ticket === null) return refuse('expired')
  const code = params.get('code')
  if (code === null) return refuse(params.get('error') === 'access_denied' ? 'cancelled' : 'failed')

  const outcome = await exchangeGoogleCode({ code, ticket, now })
  if ('refused' in outcome) return refuse(outcome.refused)
  // The read copies a calendar connected before the table existed, so its account counts below.
  await getConnection(userId, PROVIDER)
  // Imported calendars belong to the connected account, so another one never takes its place.
  const saved = await saveConnection(
    { userId, provider: PROVIDER, ...outcome.grant },
    { replaceAccount: false },
  )
  return saved ? backTo(ticket.returnTo) : refuse('other-account')
}
