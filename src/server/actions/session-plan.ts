'use server'
import { saveSessionPlanFor, type SaveSessionPlanResult } from '@/server/core/session-plan'
import { sessionUserId } from '@/server/session-user'

// Thin wrapper (cybond-specs#37): identity comes only from auth() (through
// sessionUserId, which also runs the shared limiter), then the shared core in
// src/server/core/session-plan.ts does the validation and the write. The
// export is a client-callable POST endpoint and takes no userId.

export async function saveSessionPlan(input: unknown): Promise<SaveSessionPlanResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return saveSessionPlanFor(userId, input)
}
