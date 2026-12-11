'use server'
import { revalidatePath } from 'next/cache'
import { and, count, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventTemplates, events, users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import {
  MAX_TEMPLATES,
  MAX_TEMPLATE_TITLE_LENGTH,
  TEMPLATE_CAP_ERROR,
  deleteTemplateSchema,
  renameTemplateSchema,
  saveEventAsTemplateSchema,
  templateDetails,
  templateDurationMinutes,
  type EventTemplate,
  type SaveTemplateResult,
  type TemplateFailure,
} from '@/lib/event-templates'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies an event id
// and a name (save), a template id and a name (rename) or a template id
// (delete), each parsed by a strict schema, so an extra key such as a user id
// is refused. Every read and write binds the session user in SQL: the save
// re-reads the event by id AND owner and takes its owner from the caller's own
// users row; rename and delete match the id AND the caller. No export takes a
// userId. Templates are OWNER-ONLY (tests/unit/event-templates-privacy.test.ts).
// No log line carries a name or title.

interface TemplateRenamed {
  readonly data: { readonly id: string; readonly name: string }
}
interface TemplateDeleted {
  readonly data: { readonly id: string }
}
interface SignedIn {
  readonly userId: string
}
type RenameTemplateResult = TemplateRenamed | TemplateFailure
type DeleteTemplateResult = TemplateDeleted | TemplateFailure

const UNAUTHORIZED: TemplateFailure = { error: 'Unauthorized', code: 'unauthorized' }
const RATE_LIMITED: TemplateFailure = { error: 'Too many requests', code: 'rate_limited' }
const NOT_FOUND_EVENT: TemplateFailure = { error: 'Event not found', code: 'not_found' }
const NOT_FOUND_TEMPLATE: TemplateFailure = { error: 'Template not found', code: 'not_found' }
const INVALID_DETAILS: TemplateFailure = {
  error: "This event's details can't be kept in a template",
  code: 'invalid',
}
const SETTINGS_PATH = '/settings'
const CALENDAR_PATH = '/calendar'

/** The session user's id when signed in and under the limit, else the refusal. */
async function signedInUser(): Promise<SignedIn | TemplateFailure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: saving your own template costs no AI and no money.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

function invalid(error: z.ZodError): TemplateFailure {
  return { error: error.issues.map((issue) => issue.message).join('; '), code: 'invalid' }
}

function revalidateTemplates(): void {
  revalidatePath(SETTINGS_PATH)
  revalidatePath(CALENDAR_PATH)
}

function templateCount(userId: string) {
  return db.select({ n: count() }).from(eventTemplates).where(eq(eventTemplates.userId, userId))
}

/** The event title as a template keeps it: within the cap, else the template's name. */
function keptTitle(title: string, name: string): string {
  const capped = Array.from(title).slice(0, MAX_TEMPLATE_TITLE_LENGTH).join('')
  return capped.trim() === '' ? name : capped
}

/**
 * Saves one of the caller's events as a template. The event is re-read by id
 * AND owner, and only its title, duration, color and details are copied (no
 * exercise block; links re-validated https-only). ONE statement carries the
 * write and the cap (neon-http has no transactions): INSERT ... SELECT from the
 * caller's own users row WHERE their template count is under the cap. Like
 * `addGear`, concurrent saves can overshoot the cap by the number in flight.
 */
export async function saveEventAsTemplate(input: unknown): Promise<SaveTemplateResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = saveEventAsTemplateSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { eventId, name } = parsed.data
  const { userId } = caller

  try {
    const [event] = await db
      .select({
        title: events.title,
        startAt: events.startAt,
        endAt: events.endAt,
        color: events.color,
        details: events.details,
      })
      .from(events)
      .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    if (!event) return NOT_FOUND_EVENT
    const details = templateDetails(event.details)
    if (details === null) return INVALID_DETAILS
    const title = keptTitle(event.title, name)
    const durationMinutes = templateDurationMinutes(event.startAt, event.endAt)

    const [row] = await db
      .insert(eventTemplates)
      .select((qb) =>
        qb
          .select({
            id: sql<string>`gen_random_uuid()`.as('id'),
            userId: users.id,
            name: sql<string>`${name}::text`.as('name'),
            title: sql<string>`${title}::text`.as('title'),
            durationMinutes: sql<number>`${durationMinutes}::integer`.as('duration_minutes'),
            color: sql<string | null>`${event.color}::text`.as('color'),
            details: sql<EventTemplate['details']>`${JSON.stringify(details)}::jsonb`.as('details'),
            // drizzle's insert ... select takes every column, in the table's order.
            createdAt: sql<Date>`now()`.as('created_at'),
            updatedAt: sql<Date>`now()`.as('updated_at'),
          })
          .from(users)
          .where(and(eq(users.id, userId), sql`(${templateCount(userId)}) < ${MAX_TEMPLATES}`)),
      )
      .returning({
        id: eventTemplates.id,
        name: eventTemplates.name,
        title: eventTemplates.title,
        durationMinutes: eventTemplates.durationMinutes,
        color: eventTemplates.color,
        details: eventTemplates.details,
      })
    if (!row) return { error: TEMPLATE_CAP_ERROR, code: 'cap' }
    revalidateTemplates()
    return { data: row }
  } catch (error) {
    logger.error({ error }, 'saveEventAsTemplate failed')
    return { error: 'Failed to save template', code: 'failed' }
  }
}

/** Renames one of the caller's own templates. */
export async function renameTemplate(input: unknown): Promise<RenameTemplateResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = renameTemplateSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id, name } = parsed.data

  try {
    const [row] = await db
      .update(eventTemplates)
      .set({ name, updatedAt: sql`now()` })
      .where(and(eq(eventTemplates.id, id), eq(eventTemplates.userId, caller.userId)))
      .returning({ id: eventTemplates.id, name: eventTemplates.name })
    if (!row) return NOT_FOUND_TEMPLATE
    revalidateTemplates()
    return { data: row }
  } catch (error) {
    logger.error({ error }, 'renameTemplate failed')
    return { error: 'Failed to rename template', code: 'failed' }
  }
}

/** Deletes one of the caller's own templates. An id that matches nothing is a quiet success. */
export async function deleteTemplate(input: unknown): Promise<DeleteTemplateResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = deleteTemplateSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const { id } = parsed.data

  try {
    await db
      .delete(eventTemplates)
      .where(and(eq(eventTemplates.id, id), eq(eventTemplates.userId, caller.userId)))
  } catch (error) {
    logger.error({ error }, 'deleteTemplate failed')
    return { error: 'Failed to delete template', code: 'failed' }
  }
  revalidateTemplates()
  return { data: { id } }
}
