import type { BetterAuthPlugin } from 'better-auth'
import { createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { z } from 'zod'
import { passkeyIsHeld } from './sign-in-steps'

/**
 * The engine's half of signing in with a passkey: opening the session. The
 * passkey itself is checked in src/server/mfa/passkeys.ts, before this runs.
 * `serverOnly` keeps it off the engine's own router: it opens a session for
 * any id it is given, so only src/auth.ts may reach it. A passkey removed
 * between its check and now opens nothing (`ok: false`).
 */
export function passkeySignIn() {
  return {
    id: 'passkey-sign-in',
    endpoints: {
      openPasskeySession: createAuthEndpoint.serverOnly(
        { method: 'POST', body: z.object({ userId: z.string(), passkeyId: z.string() }) },
        async (ctx) => {
          const { internalAdapter } = ctx.context
          const user = await internalAdapter.findUserById(ctx.body.userId)
          if (!user) throw new Error('A passkey was left behind by a deleted account')
          const session = await internalAdapter.createSession(user.id, false, {
            mfaPassedAt: new Date(),
          })
          // After the session exists: whichever came second sees the other.
          if (!(await passkeyIsHeld(ctx.body.passkeyId))) {
            await internalAdapter.deleteSession(session.token)
            return ctx.json({ ok: false })
          }
          await setSessionCookie(ctx, { session, user })
          return ctx.json({ ok: true })
        },
      ),
    },
  } satisfies BetterAuthPlugin
}
