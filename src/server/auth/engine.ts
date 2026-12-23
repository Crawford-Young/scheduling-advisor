import 'server-only'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { getOAuthState } from 'better-auth/api'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import type { Logger } from 'pino'
import { z } from 'zod'
import { accounts, authSessions, users } from '@/db/schema'
import { env } from '@/env'
import { BASE_SIGNIN_SCOPE } from '@/lib/google-calendar-scopes'
import { deviceLabel } from '@/lib/device-label'
import { LOGIN_PATH } from '@/lib/login-callback'
import type { PasskeyOwner } from '@/server/mfa/passkeys'
import { emailSignIn } from './email-sign-in'
import { createEngineLog } from './engine-log'
import { linkGoogleAccount } from './google-link'
import { passkeySignIn } from './passkey-sign-in'
import type { OpenSession, SessionUser } from './session'
import {
  afterSignIn,
  emailIsTaken,
  endReplacedSession,
  markEmailVerified,
  welcomeNewUser,
} from './sign-in-steps'

// The sign-in engine (cybond-specs#63): Better Auth, over the `users`,
// `accounts` and `auth_sessions` tables. Everything it can do that Cybond does
// not use is switched off here or not reachable: the app exposes one address
// of it, Google's callback, and starts and ends a session from server actions
// (src/auth.ts). Rules and reasons: docs/agents/auth-and-google.md.

const GOOGLE = 'google'
const SECONDS_PER_DAY = 86_400
const SESSION_SECONDS = 30 * SECONDS_PER_DAY
const COOKIE_PREFIX = 'cybond'

/** The `?error=` codes this file adds to the engine's own (src/lib/login-error.ts words them). */
const EMAIL_TAKEN = { error: 'account_not_linked' } as const
const EMAIL_UNVERIFIED = { error: 'email_not_verified' } as const

export interface SessionRead {
  readonly session: OpenSession | null
  /** `Set-Cookie` values that keep the browser's cookie as long-lived as the session. */
  readonly setCookies: readonly string[]
}

export interface GoogleSignIn {
  /** Where a finished sign-in lands: a checked path on this site. */
  readonly returnTo: string
  /** Where a refused one lands, with `?error=` added. */
  readonly errorTo: string
}

export interface StartedSignIn {
  /** Google's consent address. */
  readonly url: string
  /** `Set-Cookie` values; without them the browser's answer from Google is refused. */
  readonly setCookies: readonly string[]
}

export interface AuthEngine {
  /** Google's answer to a sign-in. */
  handleCallback(request: Request): Promise<Response>
  /** The session a request's cookie opens. Never writes unless `refresh` is set. */
  readSession(headers: Headers, options?: { readonly refresh: boolean }): Promise<SessionRead>
  startGoogleSignIn(headers: Headers, signIn: GoogleSignIn): Promise<StartedSignIn>
  /**
   * Leaves for Google to add it as a sign-in to the account these headers are
   * signed in to. `page` is where the answer lands, with `?error=` added when
   * it is refused. The caller has checked for a recent proof.
   */
  startGoogleLink(headers: Headers, page: string): Promise<StartedSignIn>
  /**
   * Opens a session for the owner of a passkey the caller has just checked. A
   * passkey is both steps at once, so the session starts with the second one
   * passed. Answers the `Set-Cookie` values that carry it, or null when the
   * passkey was removed since.
   */
  openPasskeySession(headers: Headers, owner: PasskeyOwner): Promise<readonly string[] | null>
  /**
   * Opens a session for whoever holds an address the caller has just had a
   * right code for, making the account when nobody does. The second step is
   * still owed. Answers the `Set-Cookie` values that carry it, or null when the
   * account has to sign in with Google.
   */
  openEmailSession(headers: Headers, email: string): Promise<readonly string[] | null>
  /** Ends the session on the server; answers the `Set-Cookie` values that clear its cookie. */
  signOut(headers: Headers): Promise<readonly string[]>
}

/** `''` is what Google's profile mapping makes of a missing name; the app's own word for it is null. */
function nameOrNull(name: string | null | undefined): string | null {
  return name ? name : null
}

function buildEngine(pool: Pool, log: Logger) {
  return betterAuth({
    appName: 'Cybond',
    baseURL: new URL(env.NEXT_PUBLIC_APP_URL).origin,
    secret: env.AUTH_SECRET,
    telemetry: { enabled: false },
    database: drizzleAdapter(drizzle({ client: pool, schema: { users, accounts, authSessions } }), {
      provider: 'pg',
      schema: { user: users, account: accounts, session: authSessions },
      // A new account and its Google sign-in are written together or not at all.
      transaction: true,
    }),
    socialProviders: {
      google: {
        clientId: env.AUTH_GOOGLE_ID,
        clientSecret: env.AUTH_GOOGLE_SECRET,
        disableDefaultScope: true,
        scope: BASE_SIGNIN_SCOPE.split(' '),
        // Signing in must never carry a calendar grant along with it.
        includeGrantedScopes: false,
      },
    },
    user: {
      fields: { emailVerified: 'emailIsVerified' },
      additionalFields: { plan: { type: 'string', required: false, input: false } },
      async validateUserInfo({ user, source }, ctx) {
        const email = user.email ?? ''
        // The engine only asks that the session the trip began with still
        // stands. The link is made here instead, tied to the session this
        // browser holds now; the engine then finds it made.
        if (source.action === 'link-account') {
          if (user.emailVerified !== true) return EMAIL_UNVERIFIED
          const { name } = ctx.context.authCookies.sessionToken
          const refusal = await linkGoogleAccount({
            userId: z.string().parse(user.id),
            sessionToken: (await ctx.getSignedCookie(name, ctx.context.secret)) || '',
            googleId: z.string().parse(source.oauth?.profile?.sub),
          })
          return refusal === null ? undefined : { error: refusal }
        }
        if (source.action === 'create-user') {
          if (user.emailVerified !== true) return EMAIL_UNVERIFIED
          if (await emailIsTaken(email)) return EMAIL_TAKEN
        }
        // Someone who already has an account keeps it, whatever Google now
        // says of the address; only a vouched-for address counts as verified.
        if (source.action === 'sign-in' && user.id && user.emailVerified === true) {
          await markEmailVerified(user.id, email)
        }
        return undefined
      },
    },
    account: {
      fields: { providerId: 'provider', accountId: 'providerAccountId' },
      // The state and PKCE verifier ride in an encrypted cookie, not a table.
      storeStateStrategy: 'cookie',
      updateAccountOnSignIn: false,
      // Another address is fine for someone who asked while signed in. The
      // engine reads that option only when linking on request, never at sign-in.
      accountLinking: { disableImplicitLinking: true, allowDifferentEmails: true },
    },
    session: {
      expiresIn: SESSION_SECONDS,
      updateAge: SECONDS_PER_DAY,
      // Every read asks the database, so an ended session ends everywhere at once.
      cookieCache: { enabled: false },
      additionalFields: {
        mfaPassedAt: { type: 'date', required: false, input: false },
        emailPassedAt: { type: 'date', required: false, input: false },
        deviceLabel: { type: 'string', required: false, input: false },
        // No default here: the engine would put it over what the endpoint sets.
        byEmailCode: { type: 'boolean', required: false, input: false },
      },
    },
    plugins: [passkeySignIn(), emailSignIn()],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({ data: { name: nameOrNull(user.name) ?? undefined } }),
          after: async (user) => welcomeNewUser(user.id, nameOrNull(user.name)),
        },
      },
      account: {
        create: {
          // Signing in needs none of Google's tokens, so none is kept.
          before: async () => {
            // Only `linkGoogleAccount` adds a sign-in to an account that exists.
            if ((await getOAuthState())?.link) return false
            return {
              data: {
                accessToken: undefined,
                refreshToken: undefined,
                idToken: undefined,
                accessTokenExpiresAt: undefined,
                refreshTokenExpiresAt: undefined,
              },
            }
          },
        },
        // After a link the engine would write Google's tokens over the row.
        update: { before: async () => false },
      },
      session: {
        create: {
          // The address and the browser's own text are not kept, so
          // `auth_sessions` has no column for either; only a coarse name is.
          before: async (session) => ({
            data: {
              ipAddress: undefined,
              userAgent: undefined,
              deviceLabel: deviceLabel(session.userAgent),
            },
          }),
          after: async (session, ctx) => {
            const { name } = ctx!.context.authCookies.sessionToken
            const before = await ctx!.getSignedCookie(name, ctx!.context.secret)
            if (before) await endReplacedSession(before)
            await afterSignIn(session.userId)
          },
        },
      },
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      database: {
        generateId: () => crypto.randomUUID(),
        // It would ask for columns Cybond leaves out on purpose (tokens, the
        // visitor's address and browser, a password). A write to a missing one
        // still throws, and tests/integration/auth-engine.pg.test.ts runs every flow.
        validateSchema: false,
      },
    },
    // One address is reachable, and it answers nobody without the state cookie.
    rateLimit: { enabled: false },
    onAPIError: {
      errorURL: LOGIN_PATH,
      // The engine's own handler logs a failed query's message, values included.
      onError: (err) => log.error({ err }, 'sign-in failed'),
    },
    logger: { log: createEngineLog(log) },
  })
}

export function createAuthEngine(pool: Pool, log: Logger): AuthEngine {
  const engine = buildEngine(pool, log)
  return {
    handleCallback: (request) => engine.handler(request),

    async readSession(headers, options) {
      const { response, headers: answered } = await engine.api.getSession({
        headers,
        query: { disableRefresh: options?.refresh !== true },
        returnHeaders: true,
      })
      const setCookies = answered.getSetCookie()
      if (!response) return { session: null, setCookies }
      const { id, name, email, emailVerified, image, plan } = response.user
      const user = {
        id,
        name: nameOrNull(name),
        email,
        emailVerified,
        image: image ?? null,
        plan: (plan ?? null) as SessionUser['plan'],
      }
      const { id: sessionId, createdAt: startedAt } = response.session
      const { mfaPassedAt, emailPassedAt, byEmailCode } = response.session
      return {
        session: {
          id: sessionId,
          user,
          startedAt,
          mfaPassedAt: mfaPassedAt ?? null,
          emailPassedAt: emailPassedAt ?? null,
          byEmailCode: byEmailCode === true,
        },
        setCookies,
      }
    },

    async startGoogleSignIn(headers, { returnTo, errorTo }) {
      const { response, headers: answered } = await engine.api.signInSocial({
        headers,
        body: { provider: GOOGLE, callbackURL: returnTo, errorCallbackURL: errorTo },
        returnHeaders: true,
      })
      return { url: z.url().parse(response.url), setCookies: answered.getSetCookie() }
    },

    async startGoogleLink(headers, page) {
      const { response, headers: answered } = await engine.api.linkSocialAccount({
        headers,
        body: {
          provider: GOOGLE,
          callbackURL: page,
          errorCallbackURL: page,
          // Google would otherwise take the account it is signed in to unasked.
          additionalParams: { prompt: 'select_account' },
        },
        returnHeaders: true,
      })
      return { url: z.url().parse(response.url), setCookies: answered.getSetCookie() }
    },

    async openPasskeySession(headers, { userId, passkeyId }) {
      const { response, headers: answered } = await engine.api.openPasskeySession({
        headers,
        body: { userId, passkeyId },
        returnHeaders: true,
      })
      return response.ok ? answered.getSetCookie() : null
    },

    async openEmailSession(headers, email) {
      const { response, headers: answered } = await engine.api.openEmailSession({
        headers,
        body: { email },
        returnHeaders: true,
      })
      return response.ok ? answered.getSetCookie() : null
    },

    async signOut(headers) {
      const { headers: answered } = await engine.api.signOut({ headers, returnHeaders: true })
      return answered.getSetCookie()
    },
  }
}
