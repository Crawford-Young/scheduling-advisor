import { refuseAllBut } from '@/server/api-v1/endpoint'
import { deleteFriend } from '@/server/api-v1/friends'

// DELETE /api/v1/friends/{friendshipId} (docs/agents/api-v1.md).

interface FriendRoute {
  readonly params: Promise<{ readonly friendshipId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function DELETE(req: Request, { params }: FriendRoute): Promise<Response> {
  return deleteFriend(req, (await params).friendshipId)
}

export const { GET, POST, PUT, PATCH, OPTIONS } = refuseAllBut('DELETE')
