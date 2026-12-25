'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { auth, signIn } from '@/auth'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { googleDisconnectRatelimit } from '@/lib/redis'
import { sameOriginPathOr } from '@/lib/same-origin-path'
import {
  CALENDAR_CONNECT_SCOPE,
  CALENDAR_IMPORT_CONNECT_SCOPE,
  hasImportScopes,
} from '@/lib/google-calendar-scopes'
import { disconnectImportSchema, type ImportDisconnectMode } from '@/lib/google-import'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import { googleConnectUrl } from '@/server/connections/google-oauth'
import { endStoredGrant } from '@/server/connections/google-revoke'
import { GOOGLE_OWN_CONNECT } from '@/server/connections/own-connect'
import { dropGoogleGrants, forgetGoogleConnection, getConnection } from '@/server/connections/store'
import { disconnectImport } from '@/server/google-import/manage'
import { GOOGLE_CONNECT_COOKIE } from '@/server/google-link-refusal'
import { googleApiRootOverride } from '@/server/services/impl/google-api-root'

// Not exported: a 'use server' file exports only its async actions.
// `redirectTo` is the client's value, so only its type is checked here; which
// paths are kept is `sameOriginPathOr`'s rule (`src/lib/same-origin-path.ts`).
// It travels in the connect cookie, and a browser drops one over 4 KB.
const MAX_REDIRECT_BYTES = 1024
const redirectToSchema = z.string().refine((path) => Buffer.byteLength(path) <= MAX_REDIRECT_BYTES)
const PROVIDER = 'google'
const MS_PER_SECOND = 1000

/** Google's consent for a calendar alone (cybond-specs#63): it cannot sign anyone in. */
async function startConnect(userId: string, returnTo: string, scope: string): Promise<never> {
  const nowSeconds = Math.floor(Date.now() / MS_PER_SECOND)
  const ticket = newConnectTicket({ userId, returnTo, nowSeconds })
  const sealed = sealConnect(ticket, PROVIDER, connectKey(env.AUTH_SECRET, PROVIDER))
  const jar = await cookies()
  jar.set(connectCookieName(PROVIDER), sealed, CONNECT_COOKIE_OPTIONS)
  redirect(googleConnectUrl(ticket, scope))
}

async function connectWithScope(redirectTo: unknown, scope: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') throw new Error('Too many requests')
  const parsed = redirectToSchema.safeParse(redirectTo)
  if (!parsed.success) throw new Error('Invalid input')

  const returnTo = sameOriginPathOr(parsed.data, '/')
  // Reconnecting asks again for the import access they already gave, so the import resumes.
  const held = await getConnection(session.user.id, PROVIDER)
  const wanted = hasImportScopes(held?.scopes) ? CALENDAR_IMPORT_CONNECT_SCOPE : scope
  // Below this branch is the Auth.js connect, the way back while the switch is off.
  // The e2e fake Google has no Auth.js sign-in, so it always takes the branch.
  if (GOOGLE_OWN_CONNECT || googleApiRootOverride() !== null) {
    return startConnect(session.user.id, returnTo, wanted)
  }

  // Names a refused link on the callback as a connect (src/server/google-link-refusal.ts).
  const jar = await cookies()
  jar.set(GOOGLE_CONNECT_COOKIE)
  await signIn(
    PROVIDER,
    { redirectTo: returnTo },
    {
      scope: wanted,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    },
  )
}

/** The insert-only connect: one calendar scope, and the import read scopes only for a person who already gave them. */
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

/** The step of a disconnect that failed, for a second try to finish. */
export type UnfinishedDisconnect = 'import' | 'disconnect'

/** How a disconnect ended. Cybond has let go of the calendar either way. */
export interface GoogleDisconnectResult {
  /**
   * True when Google may still list Cybond, so the person is told how to end that.
   * Never while another of the grants is in use here: they could end that one.
   */
  readonly leftAtGoogle: boolean
  /**
   * `import`: the import was not stopped. `disconnect`: it was, but the account is
   * still on record. Null when all of it ran. A second try finds no grant to end.
   */
  readonly unfinished: UnfinishedDisconnect | null
}

/**
 * Disconnects Google Calendar (never the sign-in): drops the tokens and revokes
 * the grant unless someone else has that Google account connected, then
 * stops the import (cybond-specs#44) with the person's answer:
 * `{ imported: 'keep' }` (the default, also for no input)
 * detaches the imported rows, `{ imported: 'remove' }` deletes the ones the
 * sync could delete. The input is parsed by a strict schema before anything runs.
 * Which account it was is forgotten last: calendars still picked came from that one.
 * It also finishes a disconnect whose import step failed after the tokens were
 * cleared (#407): Settings offers it while a calendar is still selected. Its own
 * limiter, failing open, so other actions' bursts never block it.
 */
export async function disconnectGoogleCalendar(input?: unknown): Promise<GoogleDisconnectResult> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  const limit = await checkRateLimit(session.user.id, { limiter: googleDisconnectRatelimit })
  if (limit === 'limited') throw new Error('Too many requests')
  const parsed = disconnectImportSchema.safeParse(input)
  if (!parsed.success) throw new Error('Invalid input')

  const userId = session.user.id
  const grants = await dropGoogleGrants(userId)
  const ended = await Promise.all(grants.map((grant) => endStoredGrant(userId, grant)))
  // After the tokens: access stops first, and a failed import step can be retried.
  const unfinished = await stopImportAndForget(userId, parsed.data?.imported ?? 'keep')
  revalidatePath('/', 'layout')
  const leftAtGoogle = ended.includes('left') && !ended.includes('in-use')
  return { leftAtGoogle, unfinished }
}

/** The steps after the tokens are gone. Answers the one that failed, or null. */
async function stopImportAndForget(
  userId: string,
  imported: ImportDisconnectMode,
): Promise<UnfinishedDisconnect | null> {
  try {
    await disconnectImport(userId, imported, new Date())
  } catch (err) {
    logger.error({ err, userId }, 'A disconnected Google import was not stopped')
    return 'import'
  }
  try {
    await forgetGoogleConnection(userId)
  } catch (err) {
    logger.error({ err, userId }, 'A Google disconnect was not finished after its import stopped')
    return 'disconnect'
  }
  return null
}
