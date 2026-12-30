import { postEvent } from '@/server/api-v1/calendar-writes'
import { refuseAllBut } from '@/server/api-v1/endpoint'

// POST /api/v1/events (docs/agents/api-v1.md).

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function POST(req: Request): Promise<Response> {
  return postEvent(req)
}

export const { GET, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('POST')
