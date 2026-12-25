import { logger } from '@/lib/logger'
import { OutlookError } from '@/lib/outlook-error'
import { TokenDecryptError, decryptToken } from '@/lib/token-crypto'
import {
  getConnection,
  markReconnectNeeded,
  saveRotatedTokens,
  type Connection,
  type ReadConnection,
} from '@/server/connections/store'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { outlookCredentials, type OutlookCredentials } from './config'
import { refreshTokens } from './oauth'

// One person's Microsoft access token, for the reader (cybond-specs#62). PLAIN
// server-only, never 'use server': it returns a live token, and `userId` must
// come from a verified identity.

/** A token this close to its end may run out during a call. */
const EXPIRY_MARGIN_MS = 60_000
/** One look, and one more after another run changed the connection under it. */
const MAX_ATTEMPTS = 2

interface LiveToken {
  readonly accessToken: string
  readonly expiresAt: Date
}

const isLive = (expiresAt: Date, now: Date): boolean =>
  expiresAt.getTime() - EXPIRY_MARGIN_MS > now.getTime()

interface StoredTokens {
  readonly refreshToken: string
  /** Null when it is missing or has to be refreshed first. */
  readonly live: LiveToken | null
}

function tokensOf(
  { accessToken, expiresAt }: Connection,
  read: ReadConnection,
  now: Date,
): StoredTokens {
  const refreshToken = decryptToken(read.refreshToken)
  const live = accessToken !== null && expiresAt !== null && isLive(expiresAt, now)
  return {
    refreshToken,
    live: live ? { accessToken: decryptToken(accessToken), expiresAt } : null,
  }
}

/**
 * The connection's token, refreshed when it has to be, or null when another run
 * changed the connection meanwhile. A refresh token is good once, so of two runs
 * at once one is refused: each write holds only while the row still has the grant
 * that was read, and the loser reads the winner's tokens.
 */
async function liveToken(
  userId: string,
  credentials: OutlookCredentials,
  now: Date,
): Promise<LiveToken | null> {
  const connection = await getConnection(userId, 'outlook')
  if (!connection?.id || !connection.refreshToken) throw new CalendarNotConnectedError()
  const { id, providerAccountId, refreshToken } = connection
  const read = { id, userId, providerAccountId, refreshToken }
  let stored: StoredTokens
  try {
    stored = tokensOf(connection, read, now)
  } catch (err) {
    // Only unreadable ciphertext asks for a reconnect; a misconfigured key must surface.
    if (!(err instanceof TokenDecryptError)) throw err
    logger.warn({ userId }, 'Stored Outlook tokens are undecryptable; asking for a reconnect')
    await markReconnectNeeded(read)
    throw new CalendarNotConnectedError()
  }
  if (stored.live !== null) return stored.live
  const result = await refreshTokens({ credentials, refreshToken: stored.refreshToken, now })
  if (result.kind === 'reconnect') {
    await markReconnectNeeded(read)
    return null
  }
  return (await saveRotatedTokens(read, result.tokens)) ? result.tokens : null
}

/**
 * `userId`'s access token, for as many calls as one reader makes. Reads nothing
 * until it is asked, and asks the store again only when the token runs out.
 * Throws `CalendarNotConnectedError` when the person has to connect (again), or
 * while Outlook is off, and an `OutlookError` for a fault that can pass.
 */
export function outlookAccess(
  userId: string,
  clock: () => Date = () => new Date(),
): () => Promise<string> {
  let held: LiveToken | null = null
  return async () => {
    const credentials = outlookCredentials()
    if (credentials === null) throw new CalendarNotConnectedError()
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const now = clock()
      if (held !== null && isLive(held.expiresAt, now)) return held.accessToken
      held = await liveToken(userId, credentials, now)
      if (held !== null) return held.accessToken
    }
    throw new OutlookError('token', 'other')
  }
}
