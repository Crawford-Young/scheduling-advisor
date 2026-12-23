// Better Auth configured with every flow the driver check covers. No real
// provider, mailer or secret: the OAuth provider is mocked in-process and the
// email codes are captured in memory.
import { passkey } from '@better-auth/passkey'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { emailOTP, genericOAuth, twoFactor } from 'better-auth/plugins'

export const BASE_URL = 'http://localhost:3000'
export const MOCK_PROVIDER_ID = 'mock-idp'
const PLACEHOLDER_SECRET = 'driver-check-placeholder-secret-at-least-32-chars'
const ISSUER = 'Driver check'

/** The last code the email-OTP plugin would have mailed, by address. */
export const sentCodes = new Map()

/** The last password-reset token Better Auth would have mailed, by address. */
export const sentResetTokens = new Map()

/** What the mock provider reports for the next callback, keyed by the code it "issued". */
export const mockProfiles = new Map()

/**
 * @param {object} args
 * @param {unknown} [args.db] a drizzle instance; omit for schema generation only
 * @param {Record<string, unknown>} [args.schema] the generated drizzle tables
 * @param {boolean} [args.transaction] the drizzle adapter's `transaction` option
 */
export function authOptions({ db, schema, transaction } = {}) {
  return {
    appName: ISSUER,
    baseURL: BASE_URL,
    secret: PLACEHOLDER_SECRET,
    trustedOrigins: [BASE_URL],
    database: db
      ? drizzleAdapter(db, {
          provider: 'pg',
          schema,
          ...(transaction === undefined ? {} : { transaction }),
        })
      : drizzleAdapter({}, { provider: 'pg' }),
    emailAndPassword: {
      enabled: true,
      // Makes the reset one transaction of three writes: token, sessions, password.
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, token }) {
        sentResetTokens.set(user.email, token)
      },
    },
    user: { deleteUser: { enabled: true } },
    account: {
      accountLinking: { enabled: true, trustedProviders: [MOCK_PROVIDER_ID] },
    },
    rateLimit: { enabled: false },
    plugins: [
      emailOTP({
        async sendVerificationOTP({ email, otp }) {
          sentCodes.set(email, otp)
        },
      }),
      genericOAuth({
        config: [
          {
            providerId: MOCK_PROVIDER_ID,
            clientId: 'mock-client',
            clientSecret: 'mock-client-secret',
            authorizationUrl: 'https://idp.mock.invalid/authorize',
            pkce: true,
            // The code exchange and the profile read never leave the process.
            async getToken({ code }) {
              return { accessToken: `access-${code}`, tokenType: 'Bearer' }
            },
            async getUserInfo(tokens) {
              const code = tokens.accessToken.replace(/^access-/, '')
              return mockProfiles.get(code) ?? null
            },
          },
        ],
      }),
      passkey({ rpID: 'localhost', rpName: ISSUER, origin: BASE_URL }),
      twoFactor({ issuer: ISSUER }),
    ],
  }
}

export function createAuth(args) {
  return betterAuth(authOptions(args))
}
