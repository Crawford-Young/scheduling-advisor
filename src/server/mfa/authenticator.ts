import { and, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { encode } from 'uqr'
import { db } from '@/db'
import { authenticatorApps } from '@/db/schema'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { addSecondStep, dropSecondStep, passSession, type Added } from './statements'
import { authenticatorLink, matchingStep, newSecret } from './totp'

// A person's one authenticator app (docs/agents/mfa.md). A plain server-only
// module: every caller passes the id of the session it read itself.

export interface AuthenticatorSetup {
  /** For typing by hand. Leaves the server only in this answer. */
  readonly secret: string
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

/** A new secret for an app to read. The one in use stays in use until a code from the new one is typed. */
export async function startAuthenticator(
  userId: string,
  email: string,
): Promise<AuthenticatorSetup> {
  const secret = newSecret()
  const pendingSecret = encryptToken(secret)
  await db
    .insert(authenticatorApps)
    .values({ userId, pendingSecret })
    .onConflictDoUpdate({ target: authenticatorApps.userId, set: { pendingSecret } })
  return { secret, qr: qrOf(authenticatorLink(secret, email)) }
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
  const step = matchingStep(decryptToken(pendingSecret), typed, new Date())
  if (step === null) return null
  const confirmed = db
    .update(authenticatorApps)
    .set({
      secret: pendingSecret,
      pendingSecret: null,
      lastUsedStep: step,
      confirmedAt: sql`now()`,
    })
    // Only the secret this code was checked against, whatever was started since.
    .where(and(ownedBy(userId), eq(authenticatorApps.pendingSecret, pendingSecret)))
    .returning({ userId: authenticatorApps.userId })
  return addSecondStep(userId, sessionId, confirmed)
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
  const step = matchingStep(decryptToken(secret), typed, new Date())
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

async function readApp(userId: string): Promise<typeof authenticatorApps.$inferSelect | undefined> {
  const [app] = await db.select().from(authenticatorApps).where(ownedBy(userId))
  return app
}
