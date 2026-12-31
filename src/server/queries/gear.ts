import { and, asc, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, userGear } from '@/db/schema'
import { gearSuggestionsForTitle, type GearItem, type MyGearView } from '@/lib/gear'
import { mergeRoots } from '@/lib/series-merge'

// Plain module, not `'use server'`: `getMyGear` is called from the /me
// server component and Cy's summary (src/lib/chat/gear-summary.ts), and
// `getMyGearNames` from the /goals/new, /templates, /templates/browse, /calendar
// and /events ones; never client-reachable. OWNER-ONLY: identity comes from `auth()` and every read binds
// the session user. `getMyGearFor` alone takes a user id, for a turn of Cy whose
// caller has no session; only Cy's summary may import it, so no friend, profile,
// search or MCP path can reach another person's gear
// (tests/unit/gear-privacy.test.ts, docs/agents/gear.md).

const NO_GEAR: MyGearView = { sections: [], other: [] }

/** The session user's own gear, as `getMyGearFor` reads it. Empty when signed out. */
export async function getMyGear(): Promise<MyGearView> {
  const session = await auth()
  if (!session?.user?.id) return NO_GEAR
  return getMyGearFor(session.user.id)
}

/**
 * The gear of `userId`, whom the caller has authenticated: one section per series of theirs marked as
 * using gear (by title, case-insensitively), each with its items, then Other:
 * items under no series, an unmarked one or one that is not theirs. Items are
 * oldest first. A series merged into another has no
 * section: its items are filed under the one it was merged into, or under
 * Other when that one is not marked (cybond-specs#57).
 */
export async function getMyGearFor(userId: string): Promise<MyGearView> {
  const [series, rows] = await Promise.all([
    db
      .select({
        id: eventSeries.id,
        title: eventSeries.title,
        mergedIntoId: eventSeries.mergedIntoId,
      })
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, userId), eq(eventSeries.usesGear, true)))
      .orderBy(sql`lower(${eventSeries.title})`, asc(eventSeries.id)),
    db
      .select({ id: userGear.id, name: userGear.name, seriesId: userGear.seriesId })
      .from(userGear)
      .where(eq(userGear.userId, userId))
      .orderBy(asc(userGear.createdAt), asc(userGear.id)),
  ])
  const shown = series.filter((row) => row.mergedIntoId == null)
  const marked = new Set(shown.map((row) => row.id))
  const roots = mergeRoots(series)
  const sectionOf = (seriesId: string | null): string | null => {
    const root = seriesId === null ? undefined : roots.get(seriesId)
    return root !== undefined && marked.has(root) ? root : null
  }
  const itemsWhere = (section: string | null): readonly GearItem[] =>
    rows.filter((row) => sectionOf(row.seriesId) === section).map(({ id, name }) => ({ id, name }))
  return {
    sections: shown.map(({ id, title }) => ({
      seriesId: id,
      title,
      items: itemsWhere(id),
      suggestions: gearSuggestionsForTitle(title),
    })),
    other: itemsWhere(null),
  }
}

/**
 * The names of all the session user's own gear and nothing else about it,
 * oldest first, for comparing with what a template or a habit needs. Empty
 * when signed out.
 */
export async function getMyGearNames(): Promise<string[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  const rows = await db
    .select({ name: userGear.name })
    .from(userGear)
    .where(eq(userGear.userId, session.user.id))
    .orderBy(asc(userGear.createdAt), asc(userGear.id))
  return rows.map(({ name }) => name)
}
