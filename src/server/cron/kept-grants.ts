import 'server-only'
import { and, eq, exists, lt, lte, sql } from 'drizzle-orm'
import { db } from '@/db'
import { deletedAccountGrants, promotions } from '@/db/schema'

/** How long the privacy page says a deal of a deleted account is kept, at least. */
const KEPT_FOR = '12 months'

/**
 * Deletes what is kept of the deals of deleted accounts once it is over 12
 * months old and its deal has ended, in one statement. Answers how many rows
 * went. Rejects when the statement fails.
 */
export async function sweepKeptGrants(): Promise<number> {
  const deleted = await db
    .delete(deletedAccountGrants)
    .where(
      and(
        lt(
          deletedAccountGrants.deletedOn,
          sql`(now() AT TIME ZONE 'UTC')::date - ${KEPT_FOR}::interval`,
        ),
        exists(
          db
            .select({ id: promotions.id })
            .from(promotions)
            .where(
              and(
                eq(promotions.id, deletedAccountGrants.promotionId),
                lte(promotions.endsAt, sql`now()`),
              ),
            ),
        ),
      ),
    )
    .returning({ promotionId: deletedAccountGrants.promotionId })
  return deleted.length
}
