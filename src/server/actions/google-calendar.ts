'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { auth, signIn } from '@/auth'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { googleDisconnectRatelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { sameOriginPathOr } from '@/lib/same-origin-path'
import { decryptToken } from '@/lib/token-crypto'
import {
  CALENDAR_CONNECT_SCOPE,
  CALENDAR_IMPORT_CONNECT_SCOPE,
  stripCalendarScopes,
} from '@/lib/google-calendar-scopes'
import { disconnectImportSchema } from '@/lib/google-import'
import { disconnectImport } from '@/server/google-import/manage'
import { GOOGLE_CONNECT_COOKIE } from '@/server/google-link-refusal'
import { googleRevokeUrl } from '@/server/services/impl/google-api-root'

// Not exported: a 'use server' file exports only its async actions.
// `redirectTo` is the client's value, so only its type is checked here; which
// paths are kept is `sameOriginPathOr`'s rule (`src/lib/same-origin-path.ts`).
const redirectToSchema = z.string()

async function connectWithScope(redirectTo: unknown, scope: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') throw new Error('Too many requests')
  const parsed = redirectToSchema.safeParse(redirectTo)
  if (!parsed.success) throw new Error('Invalid input')

  // Names a refused link on the callback as a connect (src/server/google-link-refusal.ts).
  const jar = await cookies()
  jar.set(GOOGLE_CONNECT_COOKIE)
  await signIn(
    'google',
    { redirectTo: sameOriginPathOr(parsed.data, '/') },
    {
      scope,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    },
  )
}

/** The insert-only connect: one calendar scope, never the import read scopes. */
export async function connectGoogleCalendar(redirectTo: unknown): Promise<void> {
  await connectWithScope(redirectTo, CALENDAR_CONNECT_SCOPE)
}

/**
 * The import connect (cybond-specs#44): the same incremental consent, adding
 * the two sensitive read scopes. Test users only until Google's verification.
 */
export async function connectGoogleCalendarImport(redirectTo: unknown): Promise<void> {
  await connectWithScope(redirectTo, CALENDAR_IMPORT_CONNECT_SCOPE)
}

/**
 * Disconnects Google Calendar: revokes the grant, clears the tokens and strips
 * the calendar scopes, then stops the import (cybond-specs#44) with the
 * person's answer: `{ imported: 'keep' }` (the default, also for no input)
 * detaches the imported rows, `{ imported: 'remove' }` deletes the ones the
 * sync could delete. The input is parsed by a strict schema before anything runs.
 * It also finishes a disconnect whose import step failed after the tokens were
 * cleared (#407): Settings offers it while a calendar is still selected. Its own
 * limiter, failing open, so other actions' bursts never block it.
 */
export async function disconnectGoogleCalendar(input?: unknown): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  const limit = await checkRateLimit(session.user.id, { limiter: googleDisconnectRatelimit })
  if (limit === 'limited') throw new Error('Too many requests')
  const parsed = disconnectImportSchema.safeParse(input)
  if (!parsed.success) throw new Error('Invalid input')

  const userId = session.user.id
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, 'google')),
  })

  if (account?.refresh_token) {
    try {
      // Token travels in the POST body — request URLs are not secret-safe.
      await fetch(googleRevokeUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: decryptToken(account.refresh_token) }),
      })
    } catch (err) {
      logger.error({ err, userId }, 'Google token revoke failed; clearing local tokens anyway')
    }
  }

  await db
    .update(accounts)
    .set({
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: stripCalendarScopes(account?.scope ?? null),
    })
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'google')))
  // After the tokens: access stops first, and a failed import step can be retried.
  await disconnectImport(userId, parsed.data?.imported ?? 'keep', new Date())
  revalidatePath('/', 'layout')
}
