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
import { exchangeGoogleCode } from '@/server/connections/google-oauth'
import { returnGrant, revokeAtGoogle } from '@/server/connections/google-revoke'
import { deleteGoogleConnection, saveConnection } from '@/server/connections/store'

// GET /api/connect/google/callback (cybond-specs#63): where Google sends the
// browser back after a calendar consent. The answer counts only against the
// signed cookie the same person's connect wrote, which is cleared once an answer
// has matched it. A signed-out caller gets the API's usual 401. It connects a calendar
// and never signs anyone in.

const PROVIDER = 'google'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_SEE_OTHER = 303

/** Absolute on our own origin, so a path can never name another host. */
function redirectTo(path: string): NextResponse {
  const response = NextResponse.redirect(new URL(path, env.NEXT_PUBLIC_APP_URL), HTTP_SEE_OTHER)
  response.headers.set('Cache-Control', 'no-store')
  return response
}

/** Ends the connect this answer matched: its cookie is spent. */
function finish(path: string): NextResponse {
  const response = redirectTo(path)
  response.cookies.set(COOKIE, '', { ...CONNECT_COOKIE_OPTIONS, maxAge: 0 })
  return response
}

const refusal = (reason: GoogleConnectRefusal): string =>
  `/settings?${CONNECT_PARAM}=${reason}#integrations`

const signedOut = (): NextResponse =>
  NextResponse.json({ error: 'Unauthorized' }, { status: HTTP_UNAUTHORIZED })

export async function GET(request: NextRequest): Promise<NextResponse> {
  const userId = (await auth())?.user?.id
  if (!userId) return signedOut()
  if ((await checkRateLimit(userId)) === 'limited') return redirectTo(refusal('failed'))

  const now = new Date()
  const params = request.nextUrl.searchParams
  const ticket = openConnect(request.cookies.get(COOKIE)?.value, {
    provider: PROVIDER,
    key: connectKey(env.AUTH_SECRET, PROVIDER),
    nowSeconds: Math.floor(now.getTime() / MS_PER_SECOND),
    userId,
    state: params.get('state'),
  })
  // The cookie may belong to a newer connect, in another tab, that is still open.
  if (ticket === null) return redirectTo(refusal('expired'))
  const code = params.get('code')
  if (code === null) {
    return finish(refusal(params.get('error') === 'access_denied' ? 'cancelled' : 'failed'))
  }

  const outcome = await exchangeGoogleCode({ code, ticket, now })
  // A grant that is not kept goes back before the redirect: the person may
  // connect again at once, and a late revoke would end the new grant too.
  if ('refused' in outcome) {
    if (outcome.unwanted) await returnGrant(userId, outcome.unwanted)
    return finish(refusal(outcome.refused))
  }
  // Imported calendars belong to the connected account, so another one never takes its place.
  if (!(await saveConnection({ userId, provider: PROVIDER, ...outcome.grant }))) {
    const { providerAccountId, refreshToken: token } = outcome.grant
    await returnGrant(userId, { providerAccountId, token })
    return finish(refusal('other-account'))
  }
  // Google was asked in between: a calendar never outlives the session that connected it.
  if (!(await stillSignedIn())) {
    const { tokens } = await deleteGoogleConnection(userId)
    await Promise.all(tokens.map((token) => revokeAtGoogle(userId, token)))
    return signedOut()
  }
  return finish(ticket.returnTo)
}
