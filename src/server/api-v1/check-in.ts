import { saveCheckInRequestSchema } from '@/lib/api-v1/contract'
import { apiData, apiError, serveWrite } from '@/server/api-v1/endpoint'
import { saveAppCheckInFor } from '@/server/core/app-check-in'

// The one write of `/api/v1` (docs/agents/api-v1.md). A plain server-only
// module, never 'use server'.

export function putCheckIn(req: Request, eventId: string): Promise<Response> {
  return serveWrite(req, saveCheckInRequestSchema, async (userId, body) => {
    const result = await saveAppCheckInFor(userId, eventId, body)
    return 'data' in result ? apiData(result.data) : apiError(result.refusal)
  })
}
