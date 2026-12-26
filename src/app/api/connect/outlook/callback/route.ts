import { NextResponse, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { env } from '@/env'
import { CONNECT_PARAM, outlookConnectValue, type OutlookConnectRefusal } from '@/lib/connections'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { outlookErrorFields } from '@/lib/outlook-error'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import { saveConnection } from '@/server/connections/store'
import { OUTLOOK_SCOPES, outlookCredentials } from '@/server/outlook/config'
import { connectRefusalOf, exchangeCode } from '@/server/outlook/oauth'

// GET /api/connect/outlook/callback (cybond-specs#62): where Microsoft sends the
// browser back after a calendar consent, under the rules of Google's callback:
// the answer counts only against the signed cookie the same person's connect
// wrote, which is cleared once an answer has matched it. The proxy answers a
// signed-out request before it gets here. It connects a calendar and never signs
// anyone in. While Outlook is off there is nothing here.

const PROVIDER = 'outlook'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_NOT_FOUND = 404
const HTTP_SEE_OTHER = 303

function answer(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store')
  return response
}

/** Absolute on our own origin, so a path can never name another host. */
const backTo = (path: string): NextResponse =>
  answer(NextResponse.redirect(new URL(path, env.NEXT_PUBLIC_APP_URL), HTTP_SEE_OTHER))

const error = (message: string, status: number): NextResponse =>
  answer(NextResponse.json({ error: message }, { status }))

const notThere = (): NextResponse => error('Not found', HTTP_NOT_FOUND)

const refuse = (reason: OutlookConnectRefusal): NextResponse =>
  backTo(`/settings?${CONNECT_PARAM}=${outlookConnectValue(reason)}#integrations`)

/** How far a request got, for the answer when it throws. */
interface Progress {
  userId?: string
  /** The answer matched the cookie, which is spent whatever comes next. */
  matched: boolean
}

/** Anything that throws is reported and answers as a failed connect, or as not there while Outlook is off. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const progress: Progress = { matched: false }
  let response: NextResponse
  try {
    response = await connect(request, progress)
  } catch (err) {
    logger.error(
      { userId: progress.userId, errorName: errorName(err), ...outlookErrorFields(err) },
      'Outlook connect failed',
    )
    reportError(err)
    response = outlookCredentials() === null ? notThere() : refuse('failed')
  }
  // Unmatched, the cookie may belong to a newer connect, in another tab, that is still open.
  if (progress.matched) {
    response.cookies.set(COOKIE, '', { ...CONNECT_COOKIE_OPTIONS, maxAge: 0 })
  }
  return response
}

async function connect(request: NextRequest, progress: Progress): Promise<NextResponse> {
  const userId = (await auth())?.user?.id
  if (!userId) return error('Unauthorized', HTTP_UNAUTHORIZED)
  progress.userId = userId
  const credentials = outlookCredentials()
  if (credentials === null) return notThere()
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
  progress.matched = true
  const code = params.get('code')
  if (code === null) {
    return refuse(connectRefusalOf(params.get('error') ?? '', params.get('error_description')))
  }

  const result = await exchangeCode({ credentials, code, ticket, now })
  if (result.kind === 'refused') return refuse(result.reason)
  // Imported calendars belong to the connected account, so another one never takes its place.
  const saved = await saveConnection({
    userId,
    provider: PROVIDER,
    providerAccountId: result.account.id,
    ...result.tokens,
    scopes: OUTLOOK_SCOPES.join(' '),
  })
  return saved ? backTo(ticket.returnTo) : refuse('other-account')
}
