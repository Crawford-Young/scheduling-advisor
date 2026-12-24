'use server'
import { z } from 'zod'
import { CONFIRMATION_MAX_LENGTH } from '@/lib/account-delete-confirmation'
import { deleteAccount, type DeleteAccountResult } from '@/server/account-delete/delete-account'
import { sessionUserId } from '@/server/session-user'

// THREAT MODEL: every export here is a client-callable POST endpoint. Whose
// account goes comes ONLY from auth() inside the function (sessionUserId, which
// also runs the shared limiter and fails OPEN: a person can delete their
// account while the limiter is down). The client supplies only the typed text,
// which the server checks again against the person's own row.

interface Failure {
  readonly error: string
}

const typedSchema = z.string().max(CONFIRMATION_MAX_LENGTH)

/**
 * Settings → Delete account. It leaves the session cookie to the client: Next
 * answers an action that changes a cookie with the page rendered again, signed
 * out, which would send the person to /login before the page has the answer.
 */
export async function deleteMyAccount(typed: unknown): Promise<DeleteAccountResult | Failure> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = typedSchema.safeParse(typed)
  if (!parsed.success) return { error: 'Invalid input' }
  return deleteAccount(userId, parsed.data)
}
