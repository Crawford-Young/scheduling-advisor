import { and, asc, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, userGear } from '@/db/schema'
import { gearSuggestionsForTitle, type GearItem, type MyGearView } from '@/lib/gear'

// Plain module, not `'use server'`: called from the /me server component only,
// never client-reachable. OWNER-ONLY: identity comes from `auth()` and both
// reads bind the session user; nothing here takes a user id, so no friend,
// profile, search, Cy or MCP path can reach another person's gear
// (tests/unit/gear-privacy.test.ts, docs/agents/gear.md).

const NO_GEAR: MyGearView = { sections: [], other: [] }

/**
 * The session user's own gear: one section per series of theirs marked as
 * using gear (by title, case-insensitively), each with its items, then Other:
 * items under no series, an unmarked one or one that is not theirs. Items are
 * oldest first. Empty when signed out.
 */
export async function getMyGear(): Promise<MyGearView> {
  const session = await auth()
  if (!session?.user?.id) return NO_GEAR
  const userId = session.user.id
  const [series, rows] = await Promise.all([
    db
      .select({ id: eventSeries.id, title: eventSeries.title })
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, userId), eq(eventSeries.usesGear, true)))
      .orderBy(sql`lower(${eventSeries.title})`, asc(eventSeries.id)),
    db
      .select({ id: userGear.id, name: userGear.name, seriesId: userGear.seriesId })
      .from(userGear)
      .where(eq(userGear.userId, userId))
      .orderBy(asc(userGear.createdAt), asc(userGear.id)),
  ])
  const marked = new Set(series.map((row) => row.id))
  const itemsWhere = (keep: (seriesId: string | null) => boolean): readonly GearItem[] =>
    rows.filter((row) => keep(row.seriesId)).map(({ id, name }) => ({ id, name }))
  return {
    sections: series.map(({ id, title }) => ({
      seriesId: id,
      title,
      items: itemsWhere((seriesId) => seriesId === id),
      suggestions: gearSuggestionsForTitle(title),
    })),
    other: itemsWhere((seriesId) => seriesId === null || !marked.has(seriesId)),
  }
}
