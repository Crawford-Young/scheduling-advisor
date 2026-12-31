/** The friend calls of a `CybondSource`. */
import type {
  AcceptFriendResponse,
  DeclineFriendResponse,
  RemoveFriendResponse,
} from '@/api/contract'
import type { Friends, FriendWeek } from '@/pure/types'

import type { ApiResult } from './source'

export interface FriendWeekQuery {
  /** Any date of the week, YYYY-MM-DD. */
  readonly week: string
  readonly timeZone?: string
}

export interface FriendsSource {
  getFriends(): Promise<ApiResult<Friends>>
  acceptFriendRequest(friendshipId: string): Promise<ApiResult<AcceptFriendResponse>>
  declineFriendRequest(friendshipId: string): Promise<ApiResult<DeclineFriendResponse>>
  removeFriend(friendshipId: string): Promise<ApiResult<RemoveFriendResponse>>
  getFriendWeek(friendshipId: string, query: FriendWeekQuery): Promise<ApiResult<FriendWeek>>
}
