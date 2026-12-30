import { createHash } from 'node:crypto'

// A plain server-only module, never 'use server': pure, no db, no session.

/** Names what the hash is for, so the same person hashed elsewhere gives another value. */
const ACCOUNT_ID_DOMAIN = 'cybond-app-account:v1:'

/**
 * The id the phone app knows a person by: one way from `users.id`, and the
 * same at every sign-in. Nothing is stored and no secret goes in, so it stays
 * the same for as long as the account does. No request takes it.
 */
export function appAccountId(userId: string): string {
  return createHash('sha256').update(`${ACCOUNT_ID_DOMAIN}${userId}`).digest('hex')
}
