import { refuseAllBut } from '@/server/api-v1/endpoint'
import { getFriends } from '@/server/api-v1/friends'

// GET /api/v1/friends (docs/agents/api-v1.md).

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function GET(req: Request): Promise<Response> {
  return getFriends(req)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
