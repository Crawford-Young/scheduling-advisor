import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers'
import { and, asc, eq, lt, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { passkeys } from '@/db/schema'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import { keepChallenge, takeChallenge } from './passkey-challenge'
import { addSecondStep, dropSecondStep, passSession, type Added } from './statements'

// Passkeys (docs/agents/mfa.md). A plain server-only module: every caller
// passes the ids of the session it read itself. A passkey is two factors by
// itself, the device and the face, finger or PIN it checks, so every request
// demands that check and every answer is refused without it.

const SITE = new URL(env.NEXT_PUBLIC_APP_URL)
const SITE_NAME = 'Cybond'
/** Far above what a person uses; it only bounds the rows. */
export const MAX_PASSKEYS = 20
const UNNAMED = 'Passkey'

type StoredPasskey = typeof passkeys.$inferSelect

const ofUser = (userId: string) => eq(passkeys.userId, userId)

const descriptor = ({ credentialId, transports }: StoredPasskey) => ({
  id: credentialId,
  transports: transports as AuthenticatorTransport[],
})

function readPasskeys(userId: string): Promise<StoredPasskey[]> {
  return db.select().from(passkeys).where(ofUser(userId)).orderBy(asc(passkeys.createdAt))
}

export interface PasskeySummary {
  readonly id: string
  readonly name: string
  readonly createdAt: Date
  readonly lastUsedAt: Date | null
}

export async function listPasskeys(userId: string): Promise<PasskeySummary[]> {
  const rows = await readPasskeys(userId)
  return rows.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt }))
}

/** What the browser needs to make a passkey, or null for someone who has as many as allowed. */
export async function startPasskeyRegistration(
  userId: string,
  email: string,
): Promise<PublicKeyCredentialCreationOptionsJSON | null> {
  const held = await readPasskeys(userId)
  if (held.length >= MAX_PASSKEYS) return null
  const options = await generateRegistrationOptions({
    rpName: SITE_NAME,
    rpID: SITE.hostname,
    userName: email,
    userID: isoUint8Array.fromUTF8String(userId),
    attestationType: 'none',
    excludeCredentials: held.map(descriptor),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  })
  await keepChallenge(options.challenge, 'register', userId)
  return options
}

/** Keeps the passkey the browser made, or null when its answer does not hold. */
export async function finishPasskeyRegistration(
  userId: string,
  sessionId: string,
  response: RegistrationResponseJSON,
  deviceName: string | null,
): Promise<Added | null> {
  const expectedChallenge = await takeChallenge('register', userId)
  if (expectedChallenge === null) return null
  const answer = await checked(() =>
    verifyRegistrationResponse({ ...expected(expectedChallenge), response }),
  )
  if (!answer?.verified) return null
  const { id, publicKey, counter, transports = [] } = answer.registrationInfo.credential
  const made = {
    userId,
    credentialId: id,
    publicKey: isoBase64URL.fromBuffer(publicKey),
    counter,
    transports,
    name: deviceName ?? UNNAMED,
  }
  return addSecondStep(userId, sessionId, (mayAdd) => insertPasskey(made, mayAdd))
}

/** Keeps a new passkey while `mayAdd` holds and there is room for one more. */
function insertPasskey(
  made: Omit<StoredPasskey, 'id' | 'createdAt' | 'lastUsedAt'>,
  mayAdd: SQL,
): SQL {
  const columns = [
    passkeys.userId,
    passkeys.credentialId,
    passkeys.publicKey,
    passkeys.counter,
    passkeys.transports,
    passkeys.name,
  ]
  const names = columns.map((column) => sql.identifier(column.name))
  return sql`(
    insert into ${passkeys} (${sql.join(names, sql`, `)})
    select ${made.userId}, ${made.credentialId}, ${made.publicKey}, ${made.counter}::bigint,
      ${sql.param(made.transports, passkeys.transports)}::text[], ${made.name}
    where ${mayAdd}
      and (select count(*) from ${passkeys} where ${ofUser(made.userId)}) < ${MAX_PASSKEYS}
    on conflict (${sql.identifier(passkeys.credentialId.name)}) do nothing
    returning user_id)`
}

/** Asks for any passkey of this site: nobody is known yet. */
export async function startPasskeySignIn(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return ask([], 'sign-in', null)
}

export interface PasskeyOwner {
  readonly userId: string
  readonly passkeyId: string
}

/** Whose passkey answered, and which, or null. The caller opens the session. */
export async function finishPasskeySignIn(
  response: AuthenticationResponseJSON,
): Promise<PasskeyOwner | null> {
  const used = await answered(response, 'sign-in', null)
  if (used === null) return null
  const [row] = await recordUse(used)
  return row === undefined ? null : { userId: row.userId, passkeyId: used.id }
}

/** Asks for one of this person's own passkeys, or null when they have none. */
export async function startPasskeyCheck(
  userId: string,
): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
  const held = await readPasskeys(userId)
  return held.length === 0 ? null : ask(held, 'confirm', userId)
}

/** Passes this session's second step with one of this person's passkeys. */
export async function finishPasskeyCheck(
  userId: string,
  sessionId: string,
  response: AuthenticationResponseJSON,
): Promise<boolean> {
  const used = await answered(response, 'confirm', userId)
  return used !== null && passSession(recordUse(used), sessionId)
}

export function removePasskey(userId: string, passkeyId: string): Promise<boolean> {
  return dropSecondStep(
    userId,
    db
      .delete(passkeys)
      .where(and(eq(passkeys.id, passkeyId), ofUser(userId)))
      .returning({ id: passkeys.id }),
  )
}

async function ask(
  allowed: readonly StoredPasskey[],
  purpose: 'confirm' | 'sign-in',
  userId: string | null,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const options = await generateAuthenticationOptions({
    rpID: SITE.hostname,
    allowCredentials: allowed.map(descriptor),
    userVerification: 'required',
  })
  await keepChallenge(options.challenge, purpose, userId)
  return options
}

const expected = (expectedChallenge: string) => ({
  expectedChallenge,
  expectedOrigin: SITE.origin,
  expectedRPID: SITE.hostname,
  requireUserVerification: true,
})

/** How a passkey names its owner: what `userID` above was made of. */
const handleOf = (userId: string): string => isoBase64URL.fromUTF8String(userId)

interface UsedPasskey {
  readonly id: string
  readonly counter: number
}

/** The passkey that gave a good answer, or null when the answer does not hold. */
async function answered(
  response: AuthenticationResponseJSON,
  purpose: 'confirm' | 'sign-in',
  userId: string | null,
): Promise<UsedPasskey | null> {
  const expectedChallenge = await takeChallenge(purpose, userId)
  if (expectedChallenge === null) return null
  const [passkey] = await db
    .select()
    .from(passkeys)
    .where(
      and(eq(passkeys.credentialId, response.id), userId === null ? undefined : ofUser(userId)),
    )
  if (passkey === undefined) return null
  // Asked of nobody in particular, the browser also says whose passkey it is.
  if (userId === null && response.response.userHandle !== handleOf(passkey.userId)) return null
  const answer = await checked(() =>
    verifyAuthenticationResponse({
      ...expected(expectedChallenge),
      response,
      credential: {
        ...descriptor(passkey),
        publicKey: isoBase64URL.toBuffer(passkey.publicKey),
        counter: passkey.counter,
      },
    }),
  )
  if (!answer?.verified) return null
  return { id: passkey.id, counter: answer.authenticationInfo.newCounter }
}

/** Not sent until it is awaited or put in a larger statement. Takes nothing once the passkey is gone or was used since. */
function recordUse({ id, counter }: UsedPasskey) {
  return (
    db
      .update(passkeys)
      .set({ counter, lastUsedAt: sql`now()` })
      // A count of 0 means the device keeps none; any other must have grown.
      .where(
        and(
          eq(passkeys.id, id),
          counter === 0 ? eq(passkeys.counter, 0) : lt(passkeys.counter, counter),
        ),
      )
      .returning({ userId: passkeys.userId })
  )
}

/** The library throws for an answer that does not hold; to us that is one more "no". */
async function checked<T>(check: () => Promise<T>): Promise<T | null> {
  try {
    return await check()
  } catch (err) {
    logger.warn({ err }, 'A passkey answer was refused')
    return null
  }
}
