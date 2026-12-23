import { and, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { encode } from 'uqr'
import { db } from '@/db'
import { authenticatorApps } from '@/db/schema'
import { logger } from '@/lib/logger'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { FRESH_MS } from './state'
import { addSecondStep, dropSecondStep, passSession, type Added } from './statements'
import { authenticatorLink, matchingStep, newSecret } from './totp'

// A person's one authenticator app (docs/agents/mfa.md). A plain server-only
// module: every caller passes the id of the session it read itself.

const MS_PER_SECOND = 1_000

export interface AuthenticatorSetup {
  /** For typing by hand. Leaves the server only in this answer. */
  readonly secret: string
  /** Opens an authenticator app on the same device. */
  readonly link: string
  readonly qr: QrCode
}

export interface QrCode {
  readonly size: number
  /** One SVG path, a unit square for each dark module. */
  readonly path: string
}

function qrOf(text: string): QrCode {
  const { size, data } = encode(text)
  const dark = data.flatMap((row, y) =>
    row.flatMap((isDark, x) => (isDark ? [`M${x} ${y}h1v1h-1z`] : [])),
  )
  return { size, path: dark.join('') }
}

const ownedBy = (userId: string) => eq(authenticatorApps.userId, userId)

/** Null for a secret that a changed key can no longer open: such an app takes no code. */
function opened(secret: string): string | null {
  try {
    return decryptToken(secret)
  } catch (err) {
    logger.warn({ err }, 'An authenticator secret could not be read')
    return null
  }
}

/**
 * A secret for an app to read. The one in use stays in use until a code from
 * the new one is typed. Starting again within minutes gives the same secret,
 * so closing the set-up midway leaves no dead entry in the app.
 */
export async function startAuthenticator(
  userId: string,
  email: string,
): Promise<AuthenticatorSetup> {
  const pendingSecret = encryptToken(newSecret())
  const recent = sql`${authenticatorApps.pendingSince} > now() - make_interval(secs => ${FRESH_MS / MS_PER_SECOND})
    and ${authenticatorApps.pendingSecret} is not null`
  const [waiting] = await db
    .insert(authenticatorApps)
    .values({ userId, pendingSecret, pendingSince: sql`now()` })
    .onConflictDoUpdate({
      target: authenticatorApps.userId,
      set: {
        pendingSecret: sql`case when ${recent} then ${authenticatorApps.pendingSecret} else excluded.pending_secret end`,
        pendingSince: sql`case when ${recent} then ${authenticatorApps.pendingSince} else excluded.pending_since end`,
      },
    })
    .returning({ pendingSecret: authenticatorApps.pendingSecret })
  const secret = decryptToken(waiting!.pendingSecret!)
  const link = authenticatorLink(secret, email)
  return { secret, link, qr: qrOf(link) }
}

/** Puts the waiting secret in use once a code from it was typed, or null when the code is wrong. */
export async function confirmAuthenticator(
  userId: string,
  sessionId: string,
  typed: string,
): Promise<Added | null> {
  const app = await readApp(userId)
  const pendingSecret = app?.pendingSecret ?? null
  if (pendingSecret === null) return null
  const step = stepOf(pendingSecret, typed)
  if (step === null) return null
  return addSecondStep(userId, sessionId, (mayAdd) =>
    db
      .update(authenticatorApps)
      .set({
        secret: pendingSecret,
        pendingSecret: null,
        pendingSince: null,
        lastUsedStep: step,
        confirmedAt: sql`now()`,
      })
      // Only the secret this code was checked against, whatever was started since.
      .where(and(ownedBy(userId), eq(authenticatorApps.pendingSecret, pendingSecret), mayAdd))
      .returning({ userId: authenticatorApps.userId }),
  )
}

/** Passes this session's second step with a code from the app. No code is taken twice. */
export async function acceptAuthenticatorCode(
  userId: string,
  sessionId: string,
  typed: string,
): Promise<boolean> {
  const app = await readApp(userId)
  const secret = app?.secret ?? null
  if (secret === null) return false
  const step = stepOf(secret, typed)
  if (step === null) return false
  const taken = db
    .update(authenticatorApps)
    .set({ lastUsedStep: step })
    .where(
      and(
        ownedBy(userId),
        eq(authenticatorApps.secret, secret),
        or(isNull(authenticatorApps.lastUsedStep), lt(authenticatorApps.lastUsedStep, step)),
      ),
    )
    .returning({ userId: authenticatorApps.userId })
  return passSession(taken, sessionId)
}

export function removeAuthenticator(userId: string): Promise<boolean> {
  return dropSecondStep(
    userId,
    db
      .delete(authenticatorApps)
      .where(ownedBy(userId))
      .returning({ userId: authenticatorApps.userId }),
  )
}

/** When the app now in use was added, or null when there is none. */
export async function authenticatorSince(userId: string): Promise<Date | null> {
  return (await readApp(userId))?.confirmedAt ?? null
}

function stepOf(encrypted: string, typed: string): number | null {
  const secret = opened(encrypted)
  return secret === null ? null : matchingStep(secret, typed, new Date())
}

async function readApp(userId: string): Promise<typeof authenticatorApps.$inferSelect | undefined> {
  const [app] = await db.select().from(authenticatorApps).where(ownedBy(userId))
  return app
}
