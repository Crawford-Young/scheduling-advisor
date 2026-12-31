import { refuseAllBut } from '@/server/api-v1/endpoint'
import { getFriendWeek } from '@/server/api-v1/friends'

// GET /api/v1/friends/{friendshipId}/week (docs/agents/api-v1.md).

interface FriendRoute {
  readonly params: Promise<{ readonly friendshipId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function GET(req: Request, { params }: FriendRoute): Promise<Response> {
  return getFriendWeek(req, (await params).friendshipId)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
