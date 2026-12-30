import { API_ROUTES } from '@/lib/api-v1/contract'
import { apiError, serveWrite, writtenResponse } from '@/server/api-v1/endpoint'
import { saveAppCheckInFor } from '@/server/core/app-check-in'

// The one write of `/api/v1` (docs/agents/api-v1.md). A plain server-only
// module, never 'use server'.

export function putCheckIn(req: Request, eventId: string): Promise<Response> {
  const route = API_ROUTES.saveCheckIn
  return serveWrite(req, route.body, async (userId, body) => {
    const result = await saveAppCheckInFor(userId, eventId, body)
    return 'data' in result ? writtenResponse(route, result.data) : apiError(result.refusal)
  })
}
