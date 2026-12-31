import { API_ROUTES } from '@/lib/api-v1/contract'
import {
  noQuerySchema,
  refusalResponse,
  serveQuery,
  serveQueryWrite,
  writtenResponse,
  type AnsweringRoute,
  type ApiRefusal,
} from '@/server/api-v1/endpoint'
import { getAppFriendWeekFor } from '@/server/api-v1/friend-week'
import {
  acceptAppFriendRequestFor,
  declineAppFriendRequestFor,
  getAppFriendsFor,
  removeAppFriendFor,
} from '@/server/core/app-friends'

// The friends routes of `/api/v1` (docs/agents/api-v1.md). A plain server-only
// module, never 'use server'.

export function getFriends(req: Request): Promise<Response> {
  return serveQuery(req, API_ROUTES.getFriends, getAppFriendsFor)
}

export function getFriendWeek(req: Request, friendshipId: string): Promise<Response> {
  return serveQuery(req, API_ROUTES.getFriendWeek, (userId, query) =>
    getAppFriendWeekFor(userId, friendshipId, query),
  )
}

/** A write the path says all of: it has no query and reads no body. */
function serveFriendWrite<Answer>(
  req: Request,
  route: AnsweringRoute<Answer>,
  write: (userId: string) => Promise<{ readonly data: Answer } | ApiRefusal>,
): Promise<Response> {
  return serveQueryWrite(req, noQuerySchema, async (userId) => {
    const result = await write(userId)
    return 'data' in result ? writtenResponse(route, result.data) : refusalResponse(result)
  })
}

export function postFriendAccept(req: Request, friendshipId: string): Promise<Response> {
  return serveFriendWrite(req, API_ROUTES.acceptFriendRequest, (userId) =>
    acceptAppFriendRequestFor(userId, friendshipId),
  )
}

export function postFriendDecline(req: Request, friendshipId: string): Promise<Response> {
  return serveFriendWrite(req, API_ROUTES.declineFriendRequest, (userId) =>
    declineAppFriendRequestFor(userId, friendshipId),
  )
}

export function deleteFriend(req: Request, friendshipId: string): Promise<Response> {
  return serveFriendWrite(req, API_ROUTES.removeFriend, (userId) =>
    removeAppFriendFor(userId, friendshipId),
  )
}
