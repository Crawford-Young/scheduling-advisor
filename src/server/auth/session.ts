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
