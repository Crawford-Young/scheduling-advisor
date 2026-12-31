import {
  idSchema,
  sharedDetailSchema,
  type ApiFriendEvent,
  type ApiFriendWeek,
  type FriendWeekQuery,
} from '@/lib/api-v1/contract'
import { resolveWeekStart } from '@/lib/calendar-week-param'
import { shiftDate } from '@/lib/day-rating'
import { NOT_FOUND } from '@/lib/refusals'
import { byId, toApiFriend } from '@/server/core/app-friends'
import { guarded, storedTimeZone, type ReadResult } from '@/server/core/read-rows'
import { getFriends } from '@/server/queries/friends'
import { getProfileWeekEvents, type ProfileWeekEvent } from '@/server/queries/profile'

// A friend's week for the phone app (docs/agents/api-v1.md), the one read of
// `/api/v1` that answers another person's events. Outside the core because no
// core file may reach the profile queries
// (tests/unit/server-core-boundary.test.ts). A plain server-only module, never
// 'use server': `userId` must come from a verified token. The events come from
// `getProfileWeekEvents` alone, which decides what this viewer may see; nothing
// here adds to it or filters it.

/** The first and last day of a week are this many days apart. */
const WEEK_LAST_DAY = 6

/** Field by field, never a spread: a field added to the query is not sent by itself. */
function toApiFriendEvent(event: ProfileWeekEvent): ApiFriendEvent {
  const times = { startAt: event.startAt.toISOString(), endAt: event.endAt.toISOString() }
  if (event.kind === 'busy') return { kind: 'busy', ...times }
  return {
    kind: 'public',
    id: event.id,
    title: event.title,
    ...times,
    allDay: event.allDay,
    color: event.color,
    location: event.location,
    description: event.description,
    completed: event.completed,
    details: event.details.map((block) => sharedDetailSchema.parse(block)),
  }
}

/**
 * The week of one friend as `userId` may see it on their profile. Only an
 * accepted friendship `userId` is part of names a friend; any other id is the
 * same NOT_FOUND.
 */
export async function getAppFriendWeekFor(
  userId: string,
  friendshipId: string,
  { week, timeZone: asked }: FriendWeekQuery,
): Promise<ReadResult<ApiFriendWeek>> {
  const id = idSchema.safeParse(friendshipId)
  if (!id.success) return { error: NOT_FOUND }
  return guarded<ApiFriendWeek>('getAppFriendWeek', userId, async () => {
    const wanted = id.data.toLowerCase()
    const friend = (await getFriends(userId)).find((row) => row.friendshipId === wanted)
    // Without a username there is no profile page, so the website shows no week either.
    if (friend === undefined || friend.username === null) return { error: NOT_FOUND }
    const timeZone = asked ?? (await storedTimeZone(userId))
    const weekStart = resolveWeekStart(week, timeZone)
    const events = await getProfileWeekEvents(userId, friend.userId, weekStart, timeZone)
    return {
      data: {
        friend: toApiFriend(friend),
        timeZone,
        weekStart,
        weekEnd: shiftDate(weekStart, WEEK_LAST_DAY),
        events: [...events]
          .sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || byId(a.id, b.id))
          .map(toApiFriendEvent),
      },
    }
  })
}
