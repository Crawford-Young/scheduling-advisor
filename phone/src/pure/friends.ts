// The people on the Friends screen, and the days of a friend's week in words.

import { yearOf } from './calendar'
import { capitalized, titlesOf } from './calendar-agenda'
import {
  MINUTES_PER_DAY,
  partsByDay,
  partTime,
  type DayPart,
  type PlacedEvent,
} from './calendar-parts'
import { formatDayTitle, weekDates } from './days'
import type { Friend, FriendEvent, Friends, FriendWeek } from './types'

const INITIALS = 2
const NO_NAME = 'Someone without a name'
/** 11:59 PM: busy from midnight to here is busy all day. */
const LAST_MINUTE = MINUTES_PER_DAY - 1

type Named = Pick<Friend, 'name' | 'username'>

/** What a person is known by, or null when nothing says. */
function knownAs({ name, username }: Named): string | null {
  return name?.trim() || username?.trim() || null
}

export function nameOf(person: Named): string {
  return knownAs(person) ?? NO_NAME
}

/** "RV"; empty when there is no name to take them from. */
export function initialsOf(person: Named): string {
  const words = (knownAs(person) ?? '').split(/\s+/).slice(0, INITIALS)
  // By character, so that one of two halves is never cut in two.
  return words
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase()
}

export function withoutRequest(list: Friends, friendshipId: string): Friends {
  return { ...list, incoming: list.incoming.filter((one) => one.friendshipId !== friendshipId) }
}

export function withoutFriend(list: Friends, friendshipId: string): Friends {
  return { ...list, friends: list.friends.filter((one) => one.friendshipId !== friendshipId) }
}

const sortedBy = (person: Named): string => (knownAs(person) ?? '').toLowerCase()

/** With the request among the friends, by name. A reload has the server's own order. */
export function withAccepted(list: Friends, friendshipId: string): Friends {
  const asked = list.incoming.find((one) => one.friendshipId === friendshipId)
  if (asked === undefined) return list
  const { requestedAt: _, ...friend } = asked
  const friends = [...withoutFriend(list, friendshipId).friends, friend]
  friends.sort((a, b) => sortedBy(a).localeCompare(sortedBy(b)))
  return { ...withoutRequest(list, friendshipId), friends }
}

export interface FriendRow {
  readonly key: string
  readonly event: FriendEvent
  /** "Busy" for time that is only taken. */
  readonly title: string
  /** "6:30 to 7:30 PM, North lawn". */
  readonly line: string
}

export interface FriendDay {
  readonly date: string
  readonly title: string
  readonly subtitle: string
  readonly rows: readonly FriendRow[]
}

interface Placed extends PlacedEvent {
  readonly shared: FriendEvent
  readonly place: number
}

/** The days of the week that have something, in the time zone of the answer. */
export function friendDays(week: FriendWeek, today: string, use24h: boolean): FriendDay[] {
  const { events, weekStart, timeZone } = week
  const placed = events.map((shared, place): Placed => {
    const { startAt, endAt } = shared
    return { startAt, endAt, allDay: shared.kind === 'public' && shared.allDay, shared, place }
  })

  function rowOf(part: DayPart<Placed>): FriendRow {
    const { shared, place } = part.event
    const isPublic = shared.kind === 'public'
    const isWholeDay = !isPublic && part.startMinute === 0 && part.endMinute >= LAST_MINUTE
    const time = isWholeDay ? 'All day' : capitalized(partTime(part, timeZone, use24h))
    return {
      // A busy one has no id, so all go by their place in the answer.
      key: String(place),
      event: shared,
      title: isPublic ? shared.title : 'Busy',
      line: isPublic && shared.location ? `${time}, ${shared.location}` : time,
    }
  }

  return partsByDay(placed, weekDates(weekStart), timeZone)
    .map(({ date, allDay, timed }) => ({
      date,
      ...titlesOf(date, today),
      rows: [...allDay, ...timed].map(rowOf).map((row) => ({ ...row, key: `${date} ${row.key}` })),
    }))
    .filter(({ rows }) => rows.length > 0)
}

const shortDate = (date: string): string => formatDayTitle(date).split(', ')[1]!

/** "Jan 3 to Jan 9", with the year when it is not all in today's, and both across New Year. */
export function weekLabel(weekStart: string, today: string): string {
  const last = weekDates(weekStart).at(-1)!
  const [from, to] = [shortDate(weekStart), shortDate(last)]
  const year = yearOf(last)
  if (yearOf(weekStart) !== year) return `${from}, ${yearOf(weekStart)} to ${to}, ${year}`
  return year === yearOf(today) ? `${from} to ${to}` : `${from} to ${to}, ${year}`
}
