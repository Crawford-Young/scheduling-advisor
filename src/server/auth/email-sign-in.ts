import type { BetterAuthPlugin } from 'better-auth'
import { createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { z } from 'zod'
import { reportError } from '@/lib/report-error'
import { signInAddress } from '@/lib/sign-in-address'
import { holdersOf } from './sign-in-steps'

/**
 * The account an address opens: the one that holds it, or a new one from
 * `create`. Null when that account signs in another way: nobody vouched for
 * its address, or more than one account holds it.
 */
async function accountFor(
  email: string,
  create: () => Promise<{ readonly id: string }>,
): Promise<string | null> {
  let holders = await holdersOf(email)
  if (holders.length === 0) {
    try {
      return (await create()).id
    } catch (error) {
      // Another browser made it in the same moment, or it cannot be made.
      holders = await holdersOf(email)
      if (holders.length === 0) throw error
    }
  }
  const [holder, another] = holders
  return holder!.verified && another === undefined ? holder!.id : null
}

/**
 * The engine's half of signing in with a code sent by email. The code itself is
 * checked in sign-in-code.ts, before this runs. `serverOnly` keeps it off the
 * engine's own router: it opens a session for any address it is given, so only
 * src/auth.ts may reach it. The second step is still owed, as after Google. No
 * session (`ok: false`) for an account that has to sign in with Google.
 */
export function emailSignIn() {
  return {
    id: 'email-sign-in',
    endpoints: {
      openEmailSession: createAuthEndpoint.serverOnly(
        { method: 'POST', body: z.object({ email: signInAddress }) },
        async (ctx) => {
          const { email } = ctx.body
          const { internalAdapter } = ctx.context
          try {
            const userId = await accountFor(email, () =>
              internalAdapter.createUser(
                { email, emailVerified: true, name: '' },
                { method: 'email-otp' },
              ),
            )
            if (userId === null) return ctx.json({ ok: false })
            const user = await internalAdapter.findUserById(userId)
            if (!user) throw new Error('The account was deleted during its sign-in')
            const session = await internalAdapter.createSession(user.id, false, {
              byEmailCode: true,
            })
            await setSessionCookie(ctx, { session, user })
            return ctx.json({ ok: true })
          } catch (error) {
            // A failed query names its values, the address among them.
            reportError(error)
            throw new Error('The sign-in with an emailed code failed')
          }
        },
      ),
    },
  } satisfies BetterAuthPlugin
}
