import { google } from 'googleapis'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { eq, and } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { decryptToken, encryptToken, TokenDecryptError } from '@/lib/token-crypto'
import { hasCalendarScopes, stripCalendarScopes } from '@/lib/google-calendar-scopes'
import { CYBOND_EVENT_ID_PROPERTY, NO_CYBOND_EVENT } from '@/lib/google-import'
import { CalendarNotConnectedError, GoogleTokenRefreshError } from '../errors'
import type { CalendarService } from '../interfaces/calendar'
import { googleApiRootOverride } from './google-api-root'

const MS_PER_SECOND = 1000
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'

/** Whether a failure is the OAuth token endpoint's answer, not the Calendar API's. */
function isTokenRefreshError(err: unknown): boolean {
  const url = (err as { config?: { url?: unknown } } | null)?.config?.url
  return (typeof url === 'string' || url instanceof URL) && String(url) === OAUTH_TOKEN_URL
}

function isInvalidGrantError(err: unknown): boolean {
  const e = err as { response?: { data?: { error?: string } }; message?: string }
  return (
    e?.response?.data?.error === 'invalid_grant' || (e?.message?.includes('invalid_grant') ?? false)
  )
}

async function clearCalendarConnection(userId: string): Promise<void> {
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, 'google')),
  })
  await db
    .update(accounts)
    .set({
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: stripCalendarScopes(account?.scope ?? null),
    })
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'google')))
}

async function persistRefreshedTokens(
  userId: string,
  tokens: { access_token?: string | null; expiry_date?: number | null },
): Promise<void> {
  const updates: { access_token?: string; expires_at?: number } = {}
  if (tokens.access_token) updates.access_token = encryptToken(tokens.access_token)
  if (tokens.expiry_date) updates.expires_at = Math.floor(tokens.expiry_date / MS_PER_SECOND)
  if (Object.keys(updates).length === 0) return
  await db
    .update(accounts)
    .set(updates)
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'google')))
}

/** Whether a stored scope string holds what one caller needs. */
export type ScopeCheck = (scope: string | null | undefined) => boolean

async function getClient(userId: string, hasScopes: ScopeCheck) {
  const account = await db.query.accounts.findFirst({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, 'google')),
  })
  if (!account?.access_token || !hasScopes(account.scope)) {
    throw new CalendarNotConnectedError()
  }

  const oauth2Client = new google.auth.OAuth2(
    process.env.AUTH_GOOGLE_ID,
    process.env.AUTH_GOOGLE_SECRET,
  )
  let accessToken: string
  let refreshToken: string | undefined
  try {
    accessToken = decryptToken(account.access_token)
    refreshToken = account.refresh_token ? decryptToken(account.refresh_token) : undefined
  } catch (err) {
    // Only an unreadable ciphertext clears; a misconfigured key must surface as a 500.
    if (!(err instanceof TokenDecryptError)) throw err
    // TOKEN_ENC_KEY was rotated (or the row is corrupt): the stored tokens can never be
    // read again, so treat the calendar as not connected and let the user reconnect.
    logger.warn({ userId }, 'Stored Google tokens are undecryptable; clearing calendar connection')
    await clearCalendarConnection(userId)
    throw new CalendarNotConnectedError()
  }
  oauth2Client.setCredentials({
    access_token: accessToken,
    refresh_token: refreshToken,
    expiry_date: account.expires_at ? account.expires_at * MS_PER_SECOND : undefined,
  })
  oauth2Client.on('tokens', (tokens) => {
    void persistRefreshedTokens(userId, tokens).catch((err: unknown) =>
      logger.error({ err, userId }, 'Failed to persist refreshed Google tokens'),
    )
  })
  // The e2e fake Google's root when the test-only override is set; otherwise the googleapis default.
  const rootUrl = googleApiRootOverride()
  return google.calendar({ version: 'v3', auth: oauth2Client, ...(rootUrl ? { rootUrl } : {}) })
}

export type CalendarClient = Awaited<ReturnType<typeof getClient>>

/**
 * Runs one Google Calendar call for `userId`, with the stored tokens. A missing
 * scope (per `hasScopes`) or undecryptable tokens throw CalendarNotConnectedError;
 * a revoked grant clears the connection and throws the same; any other token
 * refresh failure throws GoogleTokenRefreshError (no status, #753). Plain server-only
 * module: `userId` must come from a verified identity.
 */
export async function callCalendar<T>(
  userId: string,
  fn: (calendar: CalendarClient) => Promise<T>,
  hasScopes: ScopeCheck = hasCalendarScopes,
): Promise<T> {
  const calendar = await getClient(userId, hasScopes)
  try {
    return await fn(calendar)
  } catch (err) {
    if (isInvalidGrantError(err)) {
      await clearCalendarConnection(userId)
      throw new CalendarNotConnectedError()
    }
    if (isTokenRefreshError(err)) throw new GoogleTokenRefreshError(err)
    throw err
  }
}

export const googleCalendarService: CalendarService = {
  async createEvent(userId, event) {
    return callCalendar(userId, async (calendar) => {
      const res = await calendar.events.insert({
        calendarId: 'primary',
        requestBody: {
          summary: event.title,
          start: { dateTime: event.start.toISOString() },
          end: { dateTime: event.end.toISOString() },
          // The loop marker: the import skips any event carrying it.
          extendedProperties: { private: { [CYBOND_EVENT_ID_PROPERTY]: NO_CYBOND_EVENT } },
        },
      })
      logger.info({ userId, eventId: res.data.id }, 'Calendar event created')
      return {
        id: res.data.id ?? '',
        title: res.data.summary ?? '',
        start: new Date(res.data.start?.dateTime ?? ''),
        end: new Date(res.data.end?.dateTime ?? ''),
        calendarId: 'primary',
      }
    })
  },
}
