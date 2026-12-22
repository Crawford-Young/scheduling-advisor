import NextAuth from 'next-auth'
import Google from 'next-auth/providers/google'
import { DrizzleAdapter } from '@auth/drizzle-adapter'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, sessions, users, verificationTokens } from '@/db/schema'
import { env } from '@/env'
import { createAuthLogger } from '@/lib/auth-logger'
import { BASE_SIGNIN_SCOPE } from '@/lib/google-calendar-scopes'
import { encryptAccountTokenFields, syncGoogleAccount } from '@/lib/google-account-sync'
import { logger } from '@/lib/logger'
import { grantCompIfListed, parseCompedEmails } from '@/server/comped-accounts'
import { assignDefaultUsername } from '@/server/default-username'
import { grantSignupPromotions, healPromotionGrants } from '@/server/promotions'

const compedEmails = parseCompedEmails(env.COMPED_EMAILS)

const baseAdapter = DrizzleAdapter(db, {
  usersTable: users,
  accountsTable: accounts,
  sessionsTable: sessions,
  verificationTokensTable: verificationTokens,
})

export const { auth, handlers, signIn, signOut } = NextAuth({
  adapter: {
    ...baseAdapter,
    linkAccount: (account) => baseAdapter.linkAccount!(encryptAccountTokenFields(account)),
  },
  providers: [
    Google({
      clientId: env.AUTH_GOOGLE_ID,
      clientSecret: env.AUTH_GOOGLE_SECRET,
      authorization: {
        params: {
          scope: BASE_SIGNIN_SCOPE,
        },
      },
    }),
  ],
  session: { strategy: 'database' },
  // Never Auth.js's console logger: an AdapterError carries the failed query's
  // bound values (src/lib/auth-logger.ts).
  logger: createAuthLogger(logger),
  callbacks: {
    async session({ session, user }) {
      session.user.id = user.id
      const dbUser = await db.query.users.findFirst({ where: eq(users.id, user.id) })
      session.user.plan = dbUser?.plan ?? null
      return session
    },
    // The comp for listed emails (src/server/comped-accounts.ts), for accounts
    // listed after they were created; a new account has no row yet here and
    // gets it from events.createUser. It never throws, so it cannot refuse a
    // sign-in.
    async signIn({ user }) {
      await grantCompIfListed(user.email, compedEmails)
      return true
    },
  },
  events: {
    // cybond-specs#15: every new account gets a generated username. It never
    // throws, so a failure leaves the username null for the lazy layout path.
    // cybond-specs#21: then every active signup deal, once, then the comp for a
    // listed email (the new row's email, as the provider gave it). None throws.
    async createUser({ user }) {
      if (!user.id) return
      await assignDefaultUsername(user.id, user.name ?? null)
      await grantSignupPromotions(user.id)
      await grantCompIfListed(user.email, compedEmails)
    },
    // Heal first: it never throws, so a failed Google sync cannot skip it.
    async signIn({ user, account }) {
      if (user?.id) await healPromotionGrants(user.id)
      if (account?.provider === 'google') await syncGoogleAccount(account)
    },
  },
  pages: {
    signIn: '/login',
  },
})
