import { auth } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'

// A plain module (never 'use server'): the identity step every thin action
// wrapper runs before it calls the userId-parameter core (src/server/core,
// docs/agents/mcp-core.md). The id comes only from the Auth.js session, then
// the shared limiter runs on it. The limiter fails OPEN here: its outage must
// not stop a person saving their own data (src/lib/rate-limit-guard.ts).

/** The session user's id, or the error the action returns as is. */
export async function sessionUserId(): Promise<string | { readonly error: string }> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }
  return session.user.id
}
