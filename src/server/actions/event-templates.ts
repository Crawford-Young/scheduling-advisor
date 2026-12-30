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
  TEMPLATE_FULL_ERROR,
  createTemplateSchema,
  deleteTemplateSchema,
  editTemplateSchema,
  mergeTemplateDetails,
  mergeTemplateNeeds,
  renameTemplateSchema,
  saveEventAsTemplateSchema,
  storedTemplate,
  templateDetails,
  templateTime,
  type EventTemplate,
  type SaveTemplateResult,
  type TemplateFailure,
} from '@/lib/event-templates'
import { detailsStill } from '@/server/core/shared-blocks'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies an event id
// and a name (save), a template's fields (create), a template id with a name
// (rename) or with what changed (edit), or a template id (delete), each parsed
// by a strict schema, so an extra key such as a user id is refused. Every read
// and write binds the session user in SQL: save and create take the owner from
// the caller's own users row (save re-reads the event by id AND owner);
// rename, edit and delete match the id AND the caller. No export takes a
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
const CALENDAR_PATH = '/calendar'
const EVENTS_PATH = '/events'
const TEMPLATES_PATH = '/templates'
const FULL_TEMPLATE: TemplateFailure = { error: TEMPLATE_FULL_ERROR, code: 'invalid' }
// How often an edit is worked out when its list keeps changing under it.
const MAX_EDIT_ATTEMPTS = 3
const SAVE_FAILED: TemplateFailure = { error: 'Failed to save template', code: 'failed' }
// What a template write answers with: the row as the owner's reads see it.
const TEMPLATE_FIELDS = {
  id: eventTemplates.id,
  name: eventTemplates.name,
  title: eventTemplates.title,
  durationMinutes: eventTemplates.durationMinutes,
  allDay: eventTemplates.allDay,
  color: eventTemplates.color,
  details: eventTemplates.details,
  needs: eventTemplates.needs,
}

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

// The pages that read templates (/settings only links to /templates).
function revalidateTemplates(): void {
  revalidatePath(CALENDAR_PATH)
  revalidatePath(EVENTS_PATH)
  revalidatePath(TEMPLATES_PATH)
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
 * Inserts one template owned by `userId` (the session user: callers pass only
 * `auth()`'s id). ONE statement carries the write and the cap (neon-http has no
 * transactions): INSERT ... SELECT from the caller's own users row WHERE their
 * template count is under the cap. Like `addGear`, concurrent saves can
 * overshoot the cap by the number in flight. Throws as the query throws.
 */
async function insertUnderCap(
  userId: string,
  template: Omit<EventTemplate, 'id'>,
): Promise<SaveTemplateResult> {
  const [row] = await db
    .insert(eventTemplates)
    .select((qb) =>
      qb
        .select({
          id: sql<string>`gen_random_uuid()`.as('id'),
          userId: users.id,
          name: sql<string>`${template.name}::text`.as('name'),
          title: sql<string>`${template.title}::text`.as('title'),
          durationMinutes: sql<number>`${template.durationMinutes}::integer`.as('duration_minutes'),
          allDay: sql<boolean>`${template.allDay}::boolean`.as('all_day'),
          color: sql<string | null>`${template.color}::text`.as('color'),
          details: sql<EventTemplate['details']>`${JSON.stringify(template.details)}::jsonb`.as(
            'details',
          ),
          needs: sql<EventTemplate['needs']>`${JSON.stringify(template.needs)}::jsonb`.as('needs'),
          // drizzle's insert ... select takes every column, in the table's order.
          createdAt: sql<Date>`now()`.as('created_at'),
          updatedAt: sql<Date>`now()`.as('updated_at'),
        })
        .from(users)
        .where(and(eq(users.id, userId), sql`(${templateCount(userId)}) < ${MAX_TEMPLATES}`)),
    )
    .returning(TEMPLATE_FIELDS)
  if (!row) return { error: TEMPLATE_CAP_ERROR, code: 'cap' }
  revalidateTemplates()
  return { data: row }
}

/**
 * Saves one of the caller's events as a template. The event is re-read by id
 * AND owner, and only its title, duration, all-day flag, color and details are copied (no
 * exercise block; links re-validated https-only), then inserted under the cap
 * by `insertUnderCap`.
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
        allDay: events.allDay,
        color: events.color,
        details: events.details,
      })
      .from(events)
      .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    if (!event) return NOT_FOUND_EVENT
    const details = templateDetails(event.details)
    if (details === null) return INVALID_DETAILS
    const title = keptTitle(event.title, name)

    return await insertUnderCap(userId, {
      name,
      title,
      ...templateTime(event),
      color: event.color,
      details,
      needs: [],
    })
  } catch (error) {
    logger.error({ error }, 'saveEventAsTemplate failed')
    return SAVE_FAILED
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

/** Creates a template from the caller's own fields, under the cap as a save is. */
export async function createTemplate(input: unknown): Promise<SaveTemplateResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = createTemplateSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)

  try {
    return await insertUnderCap(caller.userId, parsed.data)
  } catch (error) {
    logger.error({ error }, 'createTemplate failed')
    return SAVE_FAILED
  }
}

type TemplateEdit = z.infer<typeof editTemplateSchema>

/**
 * One try at an edit of the caller's own template; null when a list it merges
 * changed between the read and the write (there is no transaction).
 */
async function tryEdit(
  userId: string,
  { id, time, details: editedDetails, needs: editedNeeds, ...plain }: TemplateEdit,
): Promise<SaveTemplateResult | null> {
  const own = and(eq(eventTemplates.id, id), eq(eventTemplates.userId, userId))
  const [row] = await db.select(TEMPLATE_FIELDS).from(eventTemplates).where(own)
  if (!row) return NOT_FOUND_TEMPLATE
  const stored = storedTemplate(row)
  const details = editedDetails && mergeTemplateDetails(editedDetails, stored.details)
  const needs = editedNeeds && mergeTemplateNeeds(editedNeeds, stored.needs)
  if (details === null || needs === null) return FULL_TEMPLATE
  const changes = { ...plain, ...time, ...(details && { details }), ...(needs && { needs }) }
  if (Object.keys(changes).length === 0) return { data: stored }

  const [saved] = await db
    .update(eventTemplates)
    .set({ ...changes, updatedAt: sql`now()` })
    .where(
      and(
        own,
        details && detailsStill(eventTemplates.details, row.details),
        needs && detailsStill(eventTemplates.needs, row.needs),
      ),
    )
    .returning(TEMPLATE_FIELDS)
  return saved ? { data: storedTemplate(saved) } : null
}

/**
 * Saves what changed in one of the caller's own templates; every other field stays
 * as stored. A list is merged over the stored one, and worked out again when that
 * changed meanwhile. A miss is `not_found`. A new meaning of the input takes a new
 * exported name, so a page loaded before it is told to reload.
 */
export async function editTemplate(input: unknown): Promise<SaveTemplateResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = editTemplateSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)

  try {
    for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
      const result = await tryEdit(caller.userId, parsed.data)
      if (result === null) continue
      if ('data' in result) revalidateTemplates()
      return result
    }
    return SAVE_FAILED
  } catch (error) {
    logger.error({ error }, 'editTemplate failed')
    return SAVE_FAILED
  }
}
