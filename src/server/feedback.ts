import {
  createFeedbackHandler,
  feedbackConfigFromEnv,
  feedbackErrorResponse,
  isAdminEmail,
  type FeedbackEnvConfig,
} from '@crawfordyoung/ui/feedback-server'
import { auth } from '@/auth'
import { env } from '@/env'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import { feedbackReportSchema } from '@/lib/schemas/feedback'
import type { SessionUser } from '@/server/auth/session'

// The server half of the admin feedback widget (cybond-specs#16): a plain
// module, never 'use server'. Identity comes only from `auth()` here.

const HTTP_NOT_FOUND = 404
const HTTP_SERVICE_UNAVAILABLE = 503
const HTTP_SERVER_ERROR_MIN = 500

/** Its own limiter bucket, so a burst of reports never eats the admin's app budget. */
const RATE_LIMIT_KEY_PREFIX = 'feedback:'

interface FeedbackRequester extends Pick<SessionUser, 'email' | 'emailVerified'> {
  readonly userId: string
}

/** Thrown by the rate-limit adapter so the route can answer 503 instead of 429. */
class LimiterUnavailableError extends Error {}

function readFeedbackConfig(): FeedbackEnvConfig {
  return feedbackConfigFromEnv({
    FEEDBACK_GITHUB_APP_ID: env.FEEDBACK_GITHUB_APP_ID,
    FEEDBACK_GITHUB_APP_PRIVATE_KEY: env.FEEDBACK_GITHUB_APP_PRIVATE_KEY,
    FEEDBACK_GITHUB_INSTALLATION_ID: env.FEEDBACK_GITHUB_INSTALLATION_ID,
    FEEDBACK_REPO: env.FEEDBACK_REPO,
    FEEDBACK_ADMIN_EMAILS: env.FEEDBACK_ADMIN_EMAILS,
  })
}

/** All five `FEEDBACK_*` variables are set; otherwise the widget is not rendered. */
export function isFeedbackConfigured(): boolean {
  try {
    readFeedbackConfig()
    return true
  } catch {
    return false
  }
}

/**
 * Whether this person's address is in `FEEDBACK_ADMIN_EMAILS`, and proven to be
 * theirs. Nobody is an admin while the variable is unset.
 */
export function isFeedbackAdmin(
  user: Pick<SessionUser, 'email' | 'emailVerified'> | undefined,
): boolean {
  return user?.emailVerified === true && isAdminEmail(user.email, env.FEEDBACK_ADMIN_EMAILS)
}

const handle = createFeedbackHandler<FeedbackRequester>({
  adapter: {
    isAdmin: (requester) => isFeedbackAdmin(requester),
    // Fail CLOSED: every allowed request files a GitHub issue.
    rateLimit: async (requester) => {
      const outcome = await checkRateLimit(`${RATE_LIMIT_KEY_PREFIX}${requester.userId}`, {
        failClosed: true,
      })
      if (outcome === 'unavailable') throw new LimiterUnavailableError()
      return outcome === 'ok'
    },
    parse: (raw) => feedbackReportSchema.parse(raw),
  },
  // Read on the first allowed request, never at build time.
  config: readFeedbackConfig,
})

/**
 * `POST /api/feedback`. Anyone but a signed-in admin gets a bare 404 before
 * the body is read; then the limiter (429, or 503 while it is down), the Zod
 * parse (400) and GitHub (502 on failure). Server-side failures are reported.
 */
export async function handleFeedbackRequest(req: Request): Promise<Response> {
  const session = await auth()
  const user = session?.user
  if (!user?.id || !isFeedbackAdmin(user)) {
    return new Response(null, { status: HTTP_NOT_FOUND })
  }

  const { id: userId, email, emailVerified } = user
  const requester: FeedbackRequester = { userId, email, emailVerified }
  try {
    const raw: unknown = await req.json().catch(() => null)
    return Response.json(await handle(raw, requester))
  } catch (error) {
    if (error instanceof LimiterUnavailableError) {
      return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: HTTP_SERVICE_UNAVAILABLE })
    }
    const response = feedbackErrorResponse(error)
    if (response.status >= HTTP_SERVER_ERROR_MIN) reportError(error)
    return response
  }
}
