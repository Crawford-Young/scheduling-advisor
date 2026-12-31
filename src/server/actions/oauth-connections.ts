'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { NOT_FOUND } from '@/lib/refusals'
import { revokeConnection as revokeGrantFor } from '@/server/oauth/store'
import { sessionUserId } from '@/server/session-user'

// THREAT MODEL (cybond-specs#37, design note §7): every export here is a
// client-callable POST endpoint. Identity comes ONLY from auth() inside the
// function (sessionUserId, which also runs the shared limiter and fails OPEN:
// ending your own connection must work while the limiter is down). The client
// supplies only the grant id; the store's UPDATE is bound to the session user,
// so another user's grant answers "Not found" and is left untouched.

const grantIdSchema = z.uuid()

// Module-private: a 'use server' file may export ONLY async functions.
interface Revoked {
  readonly ok: true
}
interface Refused {
  readonly error: string
}
type RevokeConnectionResult = Revoked | Refused

/** Settings → Connected apps → Disconnect: ends the caller's own grant and its tokens. */
export async function revokeConnection(grantId: unknown): Promise<RevokeConnectionResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = grantIdSchema.safeParse(grantId)
  if (!parsed.success) return { error: 'Invalid input' }
  if (!(await revokeGrantFor(userId, parsed.data))) return { error: NOT_FOUND }
  revalidatePath('/settings')
  return { ok: true }
}
