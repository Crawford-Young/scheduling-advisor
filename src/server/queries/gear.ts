import { asc, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { userGear } from '@/db/schema'
import type { GearItem } from '@/lib/gear'

// Plain module, not `'use server'`: called from the /me server component only,
// never client-reachable. OWNER-ONLY: identity comes from `auth()` and the read
// binds the session user; nothing here takes a user id, so no friend, profile,
// search, Cy or MCP path can reach another person's gear
// (tests/unit/gear-privacy.test.ts, docs/agents/gear.md).

/** The session user's own gear, oldest first. Empty when signed out. */
export async function getMyGear(): Promise<readonly GearItem[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return db
    .select({ id: userGear.id, name: userGear.name, group: userGear.activityGroup })
    .from(userGear)
    .where(eq(userGear.userId, session.user.id))
    .orderBy(asc(userGear.createdAt), asc(userGear.id))
}
