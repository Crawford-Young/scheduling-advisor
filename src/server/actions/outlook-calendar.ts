'use server'

import { revalidatePath } from 'next/cache'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { auth } from '@/auth'
import { env } from '@/env'
import { disconnectImportSchema } from '@/lib/google-import'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { outlookDisconnectRatelimit } from '@/lib/redis'
import { sameOriginPathOr } from '@/lib/same-origin-path'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import { deleteOutlookConnection } from '@/server/connections/store'
import { disconnectImport } from '@/server/google-import/manage'
import { outlookCredentials } from '@/server/outlook/config'
import { connectUrl } from '@/server/outlook/oauth'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function and no export takes a userId. The
// client supplies a path to return to (`sameOriginPathOr` keeps only our own) or
// a keep-or-remove answer parsed by a strict schema. No token leaves the server:
// the browser is sent to Microsoft with a state, a nonce and a PKCE challenge.

/** The path travels in the connect cookie, and a browser drops one over 4 KB. */
const MAX_REDIRECT_BYTES = 1024
const redirectToSchema = z.string().refine((path) => Buffer.byteLength(path) <= MAX_REDIRECT_BYTES)
const PROVIDER = 'outlook'
const MS_PER_SECOND = 1000

/**
 * Sends the caller to Microsoft's consent for reading their calendars
 * (cybond-specs#62), on success as Next's redirect. It cannot sign anyone in.
 * Throws while Outlook is off.
 */
export async function connectOutlookCalendar(redirectTo: unknown): Promise<void> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) throw new Error('Unauthorized')
  if ((await checkRateLimit(userId)) === 'limited') throw new Error('Too many requests')
  const parsed = redirectToSchema.safeParse(redirectTo)
  if (!parsed.success) throw new Error('Invalid input')
  const credentials = outlookCredentials()
  if (credentials === null) throw new Error('Outlook is not available')

  const ticket = newConnectTicket({
    userId,
    returnTo: sameOriginPathOr(parsed.data, '/'),
    nowSeconds: Math.floor(Date.now() / MS_PER_SECOND),
  })
  const sealed = sealConnect(ticket, PROVIDER, connectKey(env.AUTH_SECRET, PROVIDER))
  const jar = await cookies()
  jar.set(connectCookieName(PROVIDER), sealed, CONNECT_COOKIE_OPTIONS)
  redirect(connectUrl(credentials.clientId, ticket))
}

/**
 * Forgets the caller's Outlook connection, then stops the import of their
 * Outlook calendars alone with their answer: `{ imported: 'keep' }` (the default,
 * also for no input) or `{ imported: 'remove' }`. Access stops first, so a failed
 * import step can be retried. Microsoft has no call that ends one app's grant, so
 * Settings says where to do it. Works while Outlook is off: letting go is always allowed.
 */
export async function disconnectOutlookCalendar(input?: unknown): Promise<void> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) throw new Error('Unauthorized')
  const limit = await checkRateLimit(userId, { limiter: outlookDisconnectRatelimit })
  if (limit === 'limited') throw new Error('Too many requests')
  const parsed = disconnectImportSchema.safeParse(input)
  if (!parsed.success) throw new Error('Invalid input')

  await deleteOutlookConnection(userId)
  await disconnectImport(userId, parsed.data?.imported ?? 'keep', new Date(), PROVIDER)
  revalidatePath('/', 'layout')
}
