/** The demo's made-up friends, kept in memory like its events. They have no pictures. */
import type { FriendsSource } from '@/data/friends-source'
import type { Friend, FriendEvent, FriendRequest } from '@/pure/types'
import { addDays, weekStartOf } from '@/pure/days'
import { instantAt } from '@/pure/zone'

import { notFound, ok } from './demo-answers'
import { STRETCH_PLAN } from './demo-plans'

const LAST_DAY_OF_WEEK = 6

const person = (n: number, name: string, username: string): Friend => ({
  friendshipId: `00000000-0000-4000-8009-00000000000${n}`,
  name,
  username,
  image: null,
})

/** The one whose week has something of every kind. */
const ROBIN = person(1, 'Robin Vale', 'robinv')

/** The same shape of week whichever week is asked for. */
function weekOf(start: string, timeZone: string): FriendEvent[] {
  const at = (day: number, hour: number, minute = 0): string =>
    new Date(instantAt(addDays(start, day), hour, minute, timeZone)).toISOString()
  const plain = { allDay: false, color: null, location: null, description: null, completed: false }
  return [
    {
      ...plain,
      kind: 'public',
      id: 'demo-market',
      title: 'Market day',
      startAt: at(0, 0),
      endAt: at(0, 23, 59),
      allDay: true,
      details: [],
    },
    { kind: 'busy', startAt: at(1, 9), endAt: at(1, 12) },
    {
      ...plain,
      kind: 'public',
      id: 'demo-stretch',
      title: 'Stretch in the park',
      startAt: at(3, 18, 30),
      endAt: at(3, 19, 30),
      color: 'blue',
      location: 'North lawn',
      description: 'Bring a mat if you have one.',
      completed: true,
      details: [
        { id: 'n', kind: 'note', text: 'Meet by the fountain.' },
        {
          id: 'c',
          kind: 'checklist',
          label: 'Bring',
          items: [
            { text: 'Water', done: true },
            { text: 'Towel', done: false },
          ],
        },
        { id: 'l', kind: 'link', label: 'Map', url: 'https://example.com/map' },
        { id: 'x', kind: 'exercise', plan: STRETCH_PLAN },
      ],
    },
    { kind: 'busy', startAt: at(5, 14), endAt: at(5, 15, 30) },
  ]
}

export function createDemoFriends(now: () => Date, zone: string): FriendsSource {
  const requestedAt = now().toISOString()
  let friends: readonly Friend[] = [ROBIN, person(2, 'Sasha Reed', 'sashar')]
  let incoming: readonly FriendRequest[] = [{ ...person(3, 'Ash Rowan', 'ashr'), requestedAt }]
  const outgoing: readonly FriendRequest[] = [{ ...person(4, 'Kit Linden', 'kitl'), requestedAt }]
  const accepted = new Set<string>()
  const byId = <T extends Friend>(list: readonly T[], id: string): T | undefined =>
    list.find(({ friendshipId }) => friendshipId === id)

  return {
    getFriends: async () => ok({ friends, incoming, outgoing }),

    async acceptFriendRequest(id) {
      const asked = byId(incoming, id)
      if (asked === undefined) {
        return accepted.has(id) ? ok({ outcome: 'unchanged' }) : notFound()
      }
      const { requestedAt: _, ...friend } = asked
      incoming = incoming.filter((request) => request !== asked)
      friends = [...friends, friend].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
      accepted.add(id)
      return ok({ outcome: 'accepted' })
    },

    async declineFriendRequest(id) {
      if (byId(incoming, id) === undefined) return notFound()
      incoming = incoming.filter(({ friendshipId }) => friendshipId !== id)
      return ok({ outcome: 'declined' })
    },

    async removeFriend(id) {
      if (byId(friends, id) === undefined) return notFound()
      friends = friends.filter(({ friendshipId }) => friendshipId !== id)
      return ok({ outcome: 'removed' })
    },

    async getFriendWeek(id, { week, timeZone = zone }) {
      const friend = byId(friends, id)
      if (friend === undefined) return notFound()
      const weekStart = weekStartOf(week)
      const events = friend.friendshipId === ROBIN.friendshipId ? weekOf(weekStart, timeZone) : []
      const weekEnd = addDays(weekStart, LAST_DAY_OF_WEEK)
      return ok({ friend, timeZone, weekStart, weekEnd, events })
    },
  }
}
