import { google } from 'googleapis'
import { logger } from '@/lib/logger'
import { decryptToken, TokenDecryptError } from '@/lib/token-crypto'
import { hasCalendarScopes } from '@/lib/google-calendar-scopes'
import { CYBOND_EVENT_ID_PROPERTY, NO_CYBOND_EVENT } from '@/lib/google-import'
import {
  getConnection,
  markReconnectNeeded,
  saveAccessToken,
  type ReadConnection,
} from '@/server/connections/store'
import { CalendarNotConnectedError, GoogleTokenRefreshError } from '../errors'
import type { CalendarService } from '../interfaces/calendar'
import { googleApiRootOverride, googleTokenUrl, isTokenRefreshError } from './google-api-root'

function isInvalidGrantError(err: unknown): boolean {
  const e = err as { response?: { data?: { error?: string } }; message?: string }
  return (
    e?.response?.data?.error === 'invalid_grant' || (e?.message?.includes('invalid_grant') ?? false)
  )
}

/** Whether a stored scope string holds what one caller needs. */
export type ScopeCheck = (scope: string | null | undefined) => boolean

async function getClient(userId: string, hasScopes: ScopeCheck) {
  const connection = await getConnection(userId, 'google')
  if (!connection?.refreshToken || !hasScopes(connection.scopes)) {
    throw new CalendarNotConnectedError()
  }
  // As read: a later write compares against it (#193).
  const read: ReadConnection = { id: connection.id, refreshToken: connection.refreshToken }

  const oauth2Client = new google.auth.OAuth2({
    clientId: process.env.AUTH_GOOGLE_ID,
    clientSecret: process.env.AUTH_GOOGLE_SECRET,
    endpoints: { oauth2TokenUrl: googleTokenUrl() },
  })
  try {
    oauth2Client.setCredentials({
      access_token: connection.accessToken ? decryptToken(connection.accessToken) : undefined,
      refresh_token: decryptToken(connection.refreshToken),
      expiry_date: connection.expiresAt?.getTime(),
    })
  } catch (err) {
    // Only an unreadable ciphertext asks for a reconnect; a misconfigured key must surface as a 500.
    if (!(err instanceof TokenDecryptError)) throw err
    // TOKEN_ENC_KEY was rotated (or the row is corrupt): the stored tokens can never be read again.
    logger.warn({ userId }, 'Stored Google tokens are undecryptable; asking for a reconnect')
    await markReconnectNeeded(read)
    throw new CalendarNotConnectedError()
  }
  oauth2Client.on('tokens', ({ access_token: accessToken, expiry_date: expiry }) => {
    if (!accessToken) return
    void saveAccessToken(read, accessToken, expiry ? new Date(expiry) : null).catch(
      (err: unknown) => logger.error({ err, userId }, 'Failed to persist refreshed Google tokens'),
    )
  })
  // The e2e fake Google's root when the test-only override is set; otherwise the googleapis default.
  const rootUrl = googleApiRootOverride()
  const calendar = google.calendar({
    version: 'v3',
    auth: oauth2Client,
    ...(rootUrl ? { rootUrl } : {}),
  })
  return { calendar, read }
}

export type CalendarClient = Awaited<ReturnType<typeof getClient>>['calendar']

/**
 * Runs one Google Calendar call for `userId`, with the stored tokens. A missing
 * scope (per `hasScopes`) or undecryptable tokens throw CalendarNotConnectedError;
 * a revoked grant marks the connection `reconnect_needed` (unless a reconnect has
 * since replaced the refresh token) and throws the same; any other token
 * refresh failure throws GoogleTokenRefreshError (no status, #753). Plain server-only
 * module: `userId` must come from a verified identity.
 */
export async function callCalendar<T>(
  userId: string,
  fn: (calendar: CalendarClient) => Promise<T>,
  hasScopes: ScopeCheck = hasCalendarScopes,
): Promise<T> {
  const { calendar, read } = await getClient(userId, hasScopes)
  try {
    return await fn(calendar)
  } catch (err) {
    if (isInvalidGrantError(err)) {
      await markReconnectNeeded(read)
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
