import { refuseAllBut } from '@/server/api-v1/endpoint'
import { getEvent } from '@/server/api-v1/reads'

// GET /api/v1/events/{eventId} (docs/agents/api-v1.md).

interface EventRoute {
  readonly params: Promise<{ readonly eventId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function GET(req: Request, { params }: EventRoute): Promise<Response> {
  return getEvent(req, (await params).eventId)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
