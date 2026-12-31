import { asc, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventTemplates } from '@/db/schema'
import { storedTemplate, type EventTemplate } from '@/lib/event-templates'

// Plain module, not `'use server'`: called from the calendar page, the Events
// page, the Templates page and Cy's read (cy-templates.ts) only, never
// client-reachable. OWNER-ONLY: identity comes from `auth()` and the read binds
// the session user. `getMyTemplatesFor` alone takes a user id, for a turn of Cy
// whose caller has no session; only Cy's read may import it, so no friend,
// profile, search or MCP path can reach another person's templates
// (tests/unit/event-templates-privacy.test.ts, docs/agents/event-templates.md).

/** The session user's own templates, oldest first. Empty when signed out. */
export async function getMyTemplates(): Promise<readonly EventTemplate[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return getMyTemplatesFor(session.user.id)
}

/** The templates of `userId`, whom the caller has authenticated, oldest first. */
export async function getMyTemplatesFor(userId: string): Promise<readonly EventTemplate[]> {
  const rows = await db
    .select({
      id: eventTemplates.id,
      name: eventTemplates.name,
      title: eventTemplates.title,
      durationMinutes: eventTemplates.durationMinutes,
      allDay: eventTemplates.allDay,
      color: eventTemplates.color,
      details: eventTemplates.details,
      needs: eventTemplates.needs,
    })
    .from(eventTemplates)
    .where(eq(eventTemplates.userId, userId))
    .orderBy(asc(eventTemplates.createdAt), asc(eventTemplates.id))
  // Stored lists are re-validated on every read: invalid details read as no
  // blocks, and a need that is not a clean gear name is dropped.
  return rows.map(storedTemplate)
}
