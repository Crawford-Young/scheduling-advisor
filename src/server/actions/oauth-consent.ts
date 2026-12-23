'use server'
import { cookies } from 'next/headers'
import { z } from 'zod'
import { auth, stillSignedIn } from '@/auth'
import { env } from '@/env'
import { displayClientName } from '@/lib/oauth-client-name'
import { confirmPath } from '@/lib/login-callback'
import { isActivePlan } from '@/lib/plan'
import { UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { mustConfirm, type ConfirmFirst } from '@/server/mfa/actor'
import { authorizationResponseUrl } from '@/server/oauth/authorize'
import { limitAuthorize } from '@/server/oauth/authorize-seams'
import { ALWAYS_GRANTED_SCOPE, OAUTH_SCOPES } from '@/server/oauth/config'
import { checkConsent } from '@/server/oauth/consent'
import {
  CONSENT_COOKIE,
  CONSENT_COOKIE_OPTIONS,
  consentKey,
  nonceMatches,
} from '@/server/oauth/consent-cookie'
import { redirectHostOf } from '@/server/oauth/redirect-uri'
import { revokeConnection, upsertGrant } from '@/server/oauth/store'
import { issueAuthorizationCode } from '@/server/oauth/tokens'

// Threat model (cybond-specs#37, design note §2.3, §11 "Consent CSRF"): every
// export of a 'use server' file is a client-callable POST endpoint, and this
// one mints an authorization code for the caller's account. Identity comes
// ONLY from auth() inside the function; the input carries a decision, the
// form nonce and the ticked scopes, never a user, client or redirect URI.
// Those come only from the signed `__Host-` consent cookie, which must be
// bound to the auth() user, and the client and exact redirect URI are
// re-checked in the database. Next's Origin check, the SameSite cookie and
// the nonce stop a cross-site POST. The answer is the URL the page navigates
// to: a server redirect to the client would be blocked by CSP form-action.

const INVALID_MESSAGE = "This request can't be completed. Go back to the app and connect again."
const PLAN_MESSAGE = 'Connecting apps needs a Cybond plan.'
const RATE_LIMITED_MESSAGE = 'Too many requests'
const CONSENT_PAGE = '/oauth/consent'

// Module-private: a 'use server' file may export ONLY async functions.
interface Decided {
  readonly redirectTo: string
}
interface Refused {
  readonly error: string
}
type DecisionResult = Decided | Refused | ConfirmFirst

const decisionSchema = z.strictObject({
  decision: z.enum(['allow', 'deny']),
  nonce: z.string().max(128),
  scopes: z.array(z.string()).max(OAUTH_SCOPES.length),
})

export async function decideAuthorization(raw: unknown): Promise<DecisionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  const limit = await limitAuthorize(userId)
  if (limit === 'limited') return { error: RATE_LIMITED_MESSAGE }
  if (limit === 'unavailable') return { error: UNAVAILABLE_MESSAGE }

  const input = decisionSchema.safeParse(raw)
  if (!input.success) return { error: INVALID_MESSAGE }

  const cookieStore = await cookies()
  const checked = await checkConsent({
    cookieValue: cookieStore.get(CONSENT_COOKIE)?.value,
    userId,
    key: consentKey(env.AUTH_SECRET),
    nowSeconds: Math.floor(Date.now() / 1000),
  })
  if (!checked.ok || !nonceMatches(checked.ticket, input.data.nonce)) {
    return { error: INVALID_MESSAGE }
  }
  const { ticket, client } = checked
  const clearCookie = (): void => {
    cookieStore.set(CONSENT_COOKIE, '', { ...CONSENT_COOKIE_OPTIONS, maxAge: 0 })
  }

  if (input.data.decision === 'deny') {
    clearCookie()
    return {
      redirectTo: authorizationResponseUrl(
        ticket.redirectUri,
        { error: 'access_denied' },
        ticket.state,
      ),
    }
  }

  if (!isActivePlan(session.user.plan)) return { error: PLAN_MESSAGE }
  const ticked = new Set(input.data.scopes)
  if (![...ticked].every((scope) => (ticket.scopes as readonly string[]).includes(scope))) {
    return { error: INVALID_MESSAGE }
  }
  const scopes = ticket.scopes.filter(
    (scope) => scope === ALWAYS_GRANTED_SCOPE || ticked.has(scope),
  )

  // Before the cookie is cleared: the person comes back to this same request.
  if (await mustConfirm()) return { confirm: confirmPath(CONSENT_PAGE) }

  // Single use: cleared before the writes, so a failed write means authorizing again.
  clearCookie()
  const grantId = await upsertGrant({
    userId,
    clientId: client.id,
    clientName: displayClientName(client.clientName),
    redirectHost: redirectHostOf(ticket.redirectUri),
    scopes,
  })
  // A grant never outlives the session that allowed it. If that ends after
  // this check, a reset has deleted the grant and no code can be stored for it.
  if (!(await stillSignedIn())) {
    await revokeConnection(userId, grantId)
    return { error: 'Unauthorized' }
  }
  const code = await issueAuthorizationCode({
    grantId,
    clientId: client.id,
    redirectUri: ticket.redirectUri,
    codeChallenge: ticket.codeChallenge,
    resource: ticket.resource,
    scopes,
  })
  return { redirectTo: authorizationResponseUrl(ticket.redirectUri, { code }, ticket.state) }
}
