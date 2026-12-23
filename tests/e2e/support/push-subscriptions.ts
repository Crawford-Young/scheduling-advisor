import { neon, neonConfig } from '@neondatabase/serverless'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { pushSubscriptions } from '@/db/schema'
import { E2E_DATABASE_URL, NEON_SHIM_SQL_URL, SEEDED_USER } from './e2e-config'

// The local shim, as in database.ts, whose client is private to it.
neonConfig.fetchEndpoint = NEON_SHIM_SQL_URL

const db = drizzle(neon(E2E_DATABASE_URL))

/** A push subscription of the seeded user's under `endpoint`. */
export async function createPushSubscription(endpoint: string): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ userId: SEEDED_USER.id, endpoint, p256dh: 'e2e-p256dh', auth: 'e2e-auth' })
}

/** How many push subscriptions are stored under `endpoint` (0 or 1). */
export async function countPushSubscriptions(endpoint: string): Promise<number> {
  return db.$count(pushSubscriptions, eq(pushSubscriptions.endpoint, endpoint))
}
