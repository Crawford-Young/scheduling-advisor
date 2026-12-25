import { NextResponse, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { env } from '@/env'
import {
  CONNECT_PARAM,
  GRANT_LEFT,
  GRANT_LEFT_PARAM,
  type GoogleConnectRefusal,
} from '@/lib/connections'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import {
  GOOGLE_ACCOUNT_LOCK_TTL_MS,
  lockGoogleAccount,
} from '@/server/connections/google-account-lock'
import {
  exchangeGoogleCode,
  isGrantLive,
  type GoogleGrant,
} from '@/server/connections/google-oauth'
import { returnGrant } from '@/server/connections/google-revoke'
import { getConnection, saveConnection, type RevocableGrant } from '@/server/connections/store'

// GET /api/connect/google/callback (cybond-specs#63): where Google sends the
// browser back after a calendar consent. The answer counts only against the
// signed cookie the same person's connect wrote, which is cleared once an answer
// has matched it. A signed-out caller gets the API's usual 401. It connects a
// calendar and never signs anyone in.

const PROVIDER = 'google'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_SEE_OTHER = 303
/**
 * Once the account's lock is older than this, a grant is not stored any more. More than the
 * wait for the lock and for Google can take together, and it leaves the save half the lock's life.
 */
const SAVE_LATEST_MS = GOOGLE_ACCOUNT_LOCK_TTL_MS / 2

/**
 * Seconds a callback may run, pinned rather than left to the platform's default:
 * the exchange, the lock and Google's other answers can each take a while. A
 * literal: Next reads it statically.
 */
export const maxDuration = 60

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

const refusal = (reason: GoogleConnectRefusal, left = false): string =>
  `/settings?${CONNECT_PARAM}=${reason}${left ? `&${GRANT_LEFT_PARAM}=${GRANT_LEFT}` : ''}#integrations`

/**
 * Hands a refused grant back, then says why it was refused, and whether Google may
 * still have it. Never for `busy`: they are to try again, and removing Cybond at
 * Google could end the grant that try brings, or one in use here.
 */
async function refuse(
  userId: string,
  reason: GoogleConnectRefusal,
  grant: RevocableGrant,
): Promise<NextResponse> {
  const end = await returnGrant(userId, grant)
  return finish(refusal(reason, end === 'left' && reason !== 'busy'))
}

/**
 * Stores a grant: null once it is, or why not. Never throws: a failure here has a
 * person waiting on it. No revoke of the same Google account may overlap, so it
 * holds the account's lock, and first asks Google whether one ended this grant
 * before the lock was taken. Without the lock nothing is stored: with Redis down too,
 * a revoke that took it before may still be under way. Late in the lock's life nothing
 * is stored either: it could lapse, and let a revoke in, before the grant is.
 */
async function storeGrant(
  userId: string,
  grant: GoogleGrant,
): Promise<GoogleConnectRefusal | null> {
  // Before the lock is asked for, so it is never younger than this says.
  const lockedAt = Date.now()
  const lock = await lockGoogleAccount(grant.providerAccountId)
  if (lock.status !== 'held') return 'busy'
  try {
    if (!(await isGrantLive(grant.refreshToken))) return 'not-saved'
    if (Date.now() - lockedAt > SAVE_LATEST_MS) return 'busy'
    if (await saveConnection({ userId, provider: PROVIDER, ...grant })) return null
    // Imported calendars belong to the connected account, so another one does not take its place.
    const held = await getConnection(userId, PROVIDER)
    return held?.status === 'reconnect_needed' ? 'other-needs-reconnect' : 'other-account'
  } catch (err) {
    logger.error({ err, userId }, 'A Google calendar connection was not saved')
    return 'not-saved'
  } finally {
    await lock.release()
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const userId = (await auth())?.user?.id
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: HTTP_UNAUTHORIZED })
  const params = request.nextUrl.searchParams
  // A code means they agreed at Google already, and that grant is not handed back.
  if ((await checkRateLimit(userId)) === 'limited') {
    return redirectTo(refusal('failed', params.has('code')))
  }

  const now = new Date()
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
    const { refused, unwanted, mayRemain } = outcome
    return unwanted ? refuse(userId, refused, unwanted) : finish(refusal(refused, mayRemain))
  }
  const refused = await storeGrant(userId, outcome.grant)
  if (refused === null) return finish(ticket.returnTo)
  const { providerAccountId, refreshToken: token } = outcome.grant
  return refuse(userId, refused, { providerAccountId, tokens: [{ token }] })
}
