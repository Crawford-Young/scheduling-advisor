import type { users } from '@/db/schema'

/** The signed-in person, as every page, action and route sees them. */
export interface SessionUser {
  readonly id: string
  readonly name: string | null
  readonly email: string
  /** The provider vouched for `email`. Anything granted BY email asks this too. */
  readonly emailVerified: boolean
  readonly image: string | null
  readonly plan: (typeof users.$inferSelect)['plan']
}

export interface Session {
  readonly user: SessionUser
}

/**
 * A browser's session as the engine reads it, before anyone has asked whether
 * the second step was passed. Only the second step's own page and actions
 * work from one (`openSession` in src/auth.ts); everything else calls `auth()`.
 */
export interface OpenSession {
  readonly id: string
  readonly user: SessionUser
  readonly startedAt: Date
  /** When this session last passed the second step, or null if it never did. */
  readonly mfaPassedAt: Date | null
  /** When it last proved it reads the account's email, asked only after a reset. */
  readonly emailPassedAt: Date | null
  /** Opened by a code sent by email, not by Google or a passkey. */
  readonly byEmailCode: boolean
}
