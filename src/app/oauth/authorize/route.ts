import { auth } from '@/auth'
import { env } from '@/env'
import { clientIp } from '@/lib/client-ip'
import { handleAuthorize } from '@/server/oauth/authorize'
import { limitAuthorizePage, resolveAuthorizeClient } from '@/server/oauth/authorize-seams'
import { consentKey } from '@/server/oauth/consent-cookie'

// GET /oauth/authorize (cybond-specs#37, design note §2.3): the logic is in
// handleAuthorize. Only GET is exported, so Next answers 405 to the rest.
// The proxy does not guard this path: a signed-out person is sent to /login
// with a callbackUrl back here.

const MS_PER_SECOND = 1000

export async function GET(request: Request): Promise<Response> {
  return handleAuthorize(new URL(request.url), {
    // The caller's IP keys the CIMD fetch limit (limits.ts) and the page's own.
    resolveClient: (clientId) => resolveAuthorizeClient(clientId, clientIp(request)),
    rateLimit: () => limitAuthorizePage(clientIp(request)),
    sessionUserId: async () => (await auth())?.user?.id ?? null,
    consentKey: consentKey(env.AUTH_SECRET),
    nowSeconds: () => Math.floor(Date.now() / MS_PER_SECOND),
  })
}
