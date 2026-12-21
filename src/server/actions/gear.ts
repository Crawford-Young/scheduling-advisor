'use server'
import { revalidatePath } from 'next/cache'
import { and, count, eq, exists, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import type { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, userGear, users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import {
  GEAR_CAP_ERROR,
  GEAR_SERIES_UNAVAILABLE_ERROR,
  MAX_GEAR_ITEMS,
  addGearSchema,
  removeGearSchema,
  type SavedGearItem,
} from '@/lib/gear'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies a name and
// an optional series id (addGear) or a row id (removeGear), each parsed by a
// strict schema, so an extra key such as a user id is refused. Every read and
// write binds the session user in SQL: the insert takes its owner from the
// caller's own users row and names a series only when the caller's own row of
// it is marked as using gear, and the delete matches the id AND the caller, so
// another person's row id deletes nothing. No export takes a userId. Gear is
// OWNER-ONLY: it is never in a friend, profile, search, Cy or MCP shape
// (tests/unit/gear-privacy.test.ts). No log line carries an item name.

type GearErrorCode = 'unauthorized' | 'rate_limited' | 'invalid' | 'not_found' | 'cap' | 'failed'

interface GearFailure {
  readonly error: string
  readonly code: GearErrorCode
}
/** The caller's own marked series an item is shown under. */
interface ShownInSeries {
  readonly id: string
  readonly title: string
}
/**
 * A name already listed. The message names no section: the view words it with
 * the name it shows the section by (twins numbered), from `series`, which is
 * null when the item shows under Other.
 */
interface GearDuplicate {
  readonly error: string
  readonly code: 'duplicate'
  readonly series: ShownInSeries | null
}
interface GearAdded {
  readonly data: SavedGearItem
}
interface GearRemoved {
  readonly data: { readonly id: string }
}
interface SignedIn {
  readonly userId: string
}
/** A row the insert hands back, under Postgres' own column names. */
interface InsertedRow {
  readonly id: string
  readonly name: string
  readonly series_id: string | null
}
type AddGearResult = GearAdded | GearDuplicate | GearFailure
type RemoveGearResult = GearRemoved | GearFailure

const UNAUTHORIZED: GearFailure = { error: 'Unauthorized', code: 'unauthorized' }
const RATE_LIMITED: GearFailure = { error: 'Too many requests', code: 'rate_limited' }
const ME_PATH = '/me'
const DUPLICATE_ERROR = 'Already in your gear'

/** Columns named bare, as an insert's column list and its conflict target name them. */
function columnList(...columns: readonly PgColumn[]): SQL {
  return sql.join(
    columns.map((column) => sql.identifier(column.name)),
    sql`, `,
  )
}
// What addGear's insert names, the conflict target and what it returns. Never the old group
// column (#786): the database fills it, as it fills `id` and `created_at`, with its default.
const INSERTED_COLUMNS = columnList(
  userGear.userId,
  userGear.name,
  userGear.nameKey,
  userGear.seriesId,
)
const CONFLICT_TARGET = columnList(userGear.userId, userGear.nameKey)
const RETURNED_COLUMNS = columnList(userGear.id, userGear.name, userGear.seriesId)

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

/** The caller's own series of this id, when it is marked as using gear. */
function seriesTakingGear(userId: string, seriesId: string) {
  return db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.id, seriesId),
        eq(eventSeries.userId, userId),
        eq(eventSeries.usesGear, true),
      ),
    )
}

/**
 * Why an add saved nothing: the name is already listed (with the series it is
 * shown under, null for Other), the series named is not the caller's marked
 * one, or the cap.
 */
async function refusal(
  userId: string,
  nameKey: string,
  seriesId: string | null,
): Promise<GearDuplicate | GearFailure> {
  // drizzle reads the nested object as null when the left join finds no marked series.
  const [existing] = await db
    .select({ series: { id: eventSeries.id, title: eventSeries.title } })
    .from(userGear)
    .leftJoin(
      eventSeries,
      and(
        eq(eventSeries.id, userGear.seriesId),
        eq(eventSeries.userId, userId),
        eq(eventSeries.usesGear, true),
      ),
    )
    .where(and(eq(userGear.userId, userId), eq(userGear.nameKey, nameKey)))
  if (existing) {
    return { error: DUPLICATE_ERROR, code: 'duplicate', series: existing.series }
  }
  if (seriesId !== null) {
    const [series] = await seriesTakingGear(userId, seriesId)
    if (!series) return { error: GEAR_SERIES_UNAVAILABLE_ERROR, code: 'not_found' }
  }
  return { error: GEAR_CAP_ERROR, code: 'cap' }
}

/**
 * Adds an item to the caller's gear, under one of their series or Other. ONE
 * statement carries the write, the cap, the series binding and the duplicate
 * rule (neon-http has no transactions): INSERT ... SELECT from the caller's own
 * users row WHERE their item count is under the cap AND, when a series is
 * named, EXISTS the caller's own row of it marked as using gear; ON CONFLICT
 * (user_id, name_key) DO NOTHING. Concurrent adds each read the count before
 * any of them commits, so the cap can be overshot by the number of adds in
 * flight (the rate limiter bounds that while it is up); own data only. No row
 * back means a duplicate, a series that is not the caller's marked one
 * (`not_found`, the same answer for another person's, an unmarked or a
 * deleted series) or the cap.
 */
export async function addGear(input: unknown): Promise<AddGearResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = addGearSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { name, nameKey, seriesId } = parsed.data
  const { userId } = caller
  const guards = [
    eq(users.id, userId),
    sql`(${gearCount(userId)}) < ${MAX_GEAR_ITEMS}`,
    ...(seriesId === null ? [] : [exists(seriesTakingGear(userId, seriesId))]),
  ]

  try {
    // Plain `sql`, not drizzle's insert builder: the builder names every declared column, the old
    // group column included, and the contract migration can only drop it once nothing names it.
    const result = await db.execute(sql`
      insert into ${userGear} (${INSERTED_COLUMNS})
      select ${users.id}, ${name}::text, ${nameKey}::text, ${seriesId}::uuid
      from ${users}
      where ${and(...guards)}
      on conflict (${CONFLICT_TARGET}) do nothing
      returning ${RETURNED_COLUMNS}`)
    const [row] = result.rows as unknown as InsertedRow[]
    if (row) {
      revalidatePath(ME_PATH)
      return { data: { id: row.id, name: row.name, seriesId: row.series_id } }
    }
    return await refusal(userId, nameKey, seriesId)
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
