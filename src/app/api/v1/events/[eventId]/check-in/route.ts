import { refuseAllBut } from '@/server/api-v1/endpoint'
import { putCheckIn } from '@/server/api-v1/check-in'

// PUT /api/v1/events/{eventId}/check-in (docs/agents/api-v1.md).

interface CheckInRoute {
  readonly params: Promise<{ readonly eventId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function PUT(req: Request, { params }: CheckInRoute): Promise<Response> {
  return putCheckIn(req, (await params).eventId)
}

export const { GET, POST, PATCH, DELETE, OPTIONS } = refuseAllBut('PUT')
