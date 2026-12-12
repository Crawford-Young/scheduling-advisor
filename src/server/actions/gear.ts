'use server'
import { revalidatePath } from 'next/cache'
import { and, count, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { userGear, users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import {
  GEAR_CAP_ERROR,
  MAX_GEAR_ITEMS,
  addGearSchema,
  duplicateGearError,
  removeGearSchema,
  type GearItem,
} from '@/lib/gear'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies a name and a
// group (addGear) or a row id (removeGear), each parsed by a strict schema, so
// an extra key such as a user id is refused. Every read and write binds the
// session user in SQL: the insert takes its owner from the caller's own users
// row, and the delete matches the id AND the caller, so another person's row id
// deletes nothing. No export takes a userId. Gear is OWNER-ONLY: it is never in
// a friend, profile, search, Cy or MCP shape (tests/unit/gear-privacy.test.ts).
// No log line carries an item name.

type GearErrorCode = 'unauthorized' | 'rate_limited' | 'invalid' | 'duplicate' | 'cap' | 'failed'

interface GearFailure {
  readonly error: string
  readonly code: GearErrorCode
}
interface GearAdded {
  readonly data: GearItem
}
interface GearRemoved {
  readonly data: { readonly id: string }
}
interface SignedIn {
  readonly userId: string
}
type AddGearResult = GearAdded | GearFailure
type RemoveGearResult = GearRemoved | GearFailure

const UNAUTHORIZED: GearFailure = { error: 'Unauthorized', code: 'unauthorized' }
const RATE_LIMITED: GearFailure = { error: 'Too many requests', code: 'rate_limited' }
const ME_PATH = '/me'

/** The session user's id when signed in and under the limit, else the refusal. */
async function signedInUser(): Promise<SignedIn | GearFailure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: saving your own gear costs no AI and no money.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

function invalid(error: z.ZodError): GearFailure {
  return { error: error.issues.map((issue) => issue.message).join('; '), code: 'invalid' }
}

function gearCount(userId: string) {
  return db.select({ n: count() }).from(userGear).where(eq(userGear.userId, userId))
}

/**
 * Adds an item to the caller's gear. ONE statement carries the write, the cap
 * and the duplicate rule (neon-http has no transactions): INSERT ... SELECT
 * from the caller's own users row WHERE their item count is under the cap, ON
 * CONFLICT (user_id, name_key) DO NOTHING. Concurrent adds each read the count
 * before any of them commits, so the cap can be overshot by the number of adds
 * in flight (the rate limiter bounds that while it is up); own data only. No
 * row back means a duplicate (named with the group it is in) or the cap.
 */
export async function addGear(input: unknown): Promise<AddGearResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = addGearSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { name, nameKey, group } = parsed.data
  const { userId } = caller

  try {
    const [row] = await db
      .insert(userGear)
      .select((qb) =>
        qb
          .select({
            id: sql<string>`gen_random_uuid()`.as('id'),
            userId: users.id,
            name: sql<string>`${name}::text`.as('name'),
            nameKey: sql<string>`${nameKey}::text`.as('name_key'),
            activityGroup: sql<typeof group>`${group}::text`.as('activity_group'),
            // Every column in table order, or drizzle refuses the insert-select.
            seriesId: sql<string | null>`null::uuid`.as('series_id'),
            createdAt: sql<Date>`now()`.as('created_at'),
          })
          .from(users)
          .where(and(eq(users.id, userId), sql`(${gearCount(userId)}) < ${MAX_GEAR_ITEMS}`)),
      )
      .onConflictDoNothing({ target: [userGear.userId, userGear.nameKey] })
      .returning({ id: userGear.id, name: userGear.name, group: userGear.activityGroup })
    if (row) {
      revalidatePath(ME_PATH)
      return { data: row }
    }
    const [existing] = await db
      .select({ group: userGear.activityGroup })
      .from(userGear)
      .where(and(eq(userGear.userId, userId), eq(userGear.nameKey, nameKey)))
    if (existing) return { error: duplicateGearError(existing.group), code: 'duplicate' }
    return { error: GEAR_CAP_ERROR, code: 'cap' }
  } catch (error) {
    logger.error({ error }, 'addGear failed')
    return { error: 'Failed to save gear', code: 'failed' }
  }
}

/** Removes one of the caller's own items. An id that matches nothing is a quiet success. */
export async function removeGear(input: unknown): Promise<RemoveGearResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = removeGearSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id } = parsed.data

  try {
    await db.delete(userGear).where(and(eq(userGear.id, id), eq(userGear.userId, caller.userId)))
  } catch (error) {
    logger.error({ error }, 'removeGear failed')
    return { error: 'Failed to remove gear', code: 'failed' }
  }
  revalidatePath(ME_PATH)
  return { data: { id } }
}
