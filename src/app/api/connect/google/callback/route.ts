import { NextResponse, type NextRequest } from 'next/server'
import { auth, stillSignedIn } from '@/auth'
import { env } from '@/env'
import { CONNECT_PARAM, type GoogleConnectRefusal } from '@/lib/connections'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import { revokeAtGoogle } from '@/server/connections/forget'
import { exchangeGoogleCode } from '@/server/connections/google-oauth'
import { deleteGoogleConnection, getConnection, saveConnection } from '@/server/connections/store'

// GET /api/connect/google/callback (cybond-specs#63): where Google sends the
// browser back after a calendar consent. The answer counts only against the
// signed cookie the same person's connect wrote, which every redirect from here
// clears. A signed-out caller gets the API's usual 401. It connects a calendar
// and never signs anyone in.

const PROVIDER = 'google'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_SEE_OTHER = 303

/** Absolute on our own origin, so a path can never name another host. */
function backTo(path: string): NextResponse {
  const response = NextResponse.redirect(new URL(path, env.NEXT_PUBLIC_APP_URL), HTTP_SEE_OTHER)
  response.cookies.set(COOKIE, '', { ...CONNECT_COOKIE_OPTIONS, maxAge: 0 })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

const refuse = (reason: GoogleConnectRefusal): NextResponse =>
  backTo(`/settings?${CONNECT_PARAM}=${reason}#integrations`)

const signedOut = (): NextResponse =>
  NextResponse.json({ error: 'Unauthorized' }, { status: HTTP_UNAUTHORIZED })

export async function GET(request: NextRequest): Promise<NextResponse> {
  const userId = (await auth())?.user?.id
  if (!userId) return signedOut()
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
  if (!saved) return refuse('other-account')
  // Google was asked in between: a calendar never outlives the session that connected it.
  if (!(await stillSignedIn())) {
    const forgotten = await deleteGoogleConnection(userId)
    await Promise.all(forgotten.map((token) => revokeAtGoogle(userId, token)))
    return signedOut()
  }
  return backTo(ticket.returnTo)
}
