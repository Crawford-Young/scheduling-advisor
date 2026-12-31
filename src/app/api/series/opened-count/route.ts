import { auth } from '@/auth'
import { HTTP_UNAUTHORIZED } from '@/lib/login-callback'
import { openedCountInput } from '@/lib/opened-count'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { openedCountRatelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import type { OpenedCountResult } from '@/server/core/series-opened-count'
import { countOpenedSessions } from '@/server/queries/opened-count'

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500

const answer = (body: unknown, status: number): Response =>
  Response.json(body, { status, headers: NO_STORE })

/** The count, or null when it could not be read, which is reported. */
async function countOrNull(input: unknown): Promise<OpenedCountResult | null> {
  try {
    return await countOpenedSessions(input)
  } catch (error) {
    reportError(error)
    return null
  }
}

/**
 * How many upcoming sessions of one of the session user's series a save would
 * open when it shares them too: a number alone, for the forms to ask with.
 * Identity comes only from `auth()`, and the query is validated behind it. A
 * route handler and not a server action (#822): Next sends a page's actions one
 * at a time, so the save would wait behind this read.
 */
export async function GET(request: Request): Promise<Response> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return answer({ error: 'Unauthorized' }, HTTP_UNAUTHORIZED)
  if ((await checkRateLimit(userId, { limiter: openedCountRatelimit })) === 'limited') {
    return answer({ error: 'Too many requests' }, HTTP_TOO_MANY_REQUESTS)
  }
  const result = await countOrNull(openedCountInput(new URL(request.url).searchParams))
  if (result === null) return answer({ error: 'Count failed' }, HTTP_SERVER_ERROR)
  if ('error' in result) return answer({ error: result.error }, HTTP_BAD_REQUEST)
  return answer(result.data, HTTP_OK)
}
