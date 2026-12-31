import { refuseAllBut } from '@/server/api-v1/endpoint'
import { postFriendAccept } from '@/server/api-v1/friends'

// POST /api/v1/friends/{friendshipId}/accept (docs/agents/api-v1.md).

interface FriendRoute {
  readonly params: Promise<{ readonly friendshipId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function POST(req: Request, { params }: FriendRoute): Promise<Response> {
  return postFriendAccept(req, (await params).friendshipId)
}

export const { GET, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('POST')
