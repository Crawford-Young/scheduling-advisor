import { createApiClient } from '@/api/client'
import type { FetchInit, FetchResponse } from '@/api/transport'
import { friendWeekSchema } from '@/api/contract'
import { createDemoSource } from '@/demo/demo-source'

import { createLiveSource } from './source'

const NOW = new Date('2027-01-05T12:00:00.000Z')
const WEEK = { week: '2027-01-05', timeZone: 'UTC' }

function recorded(): { calls: string[]; client: ReturnType<typeof createApiClient> } {
  const calls: string[] = []
  const fetch = async (url: string, init: FetchInit): Promise<FetchResponse> => {
    calls.push(`${init.method} ${url}`)
    return { status: 404, headers: { get: () => null }, text: async () => '' }
  }
  const client = createApiClient({
    baseUrl: 'https://api.test',
    fetch,
    getAccessToken: async () => 'token',
    onUnauthorized: async () => null,
  })
  return { calls, client }
}

it('asks the friend routes, and sends nothing once the sign-in is over', async () => {
  const { calls, client } = recorded()
  let open = true
  const source = createLiveSource(client, () => open)
  await source.getFriends()
  await source.acceptFriendRequest('a b')
  await source.declineFriendRequest('f')
  await source.removeFriend('f')
  await source.getFriendWeek('f', WEEK)
  expect(calls).toEqual([
    'GET https://api.test/friends',
    'POST https://api.test/friends/a%20b/accept',
    'POST https://api.test/friends/f/decline',
    'DELETE https://api.test/friends/f',
    'GET https://api.test/friends/f/week?week=2027-01-05&timeZone=UTC',
  ])
  open = false
  expect(await source.getFriends()).toEqual({ ok: false, error: { kind: 'unauthorized' } })
  expect(calls).toHaveLength(5)
})

it('shows an event of an unknown kind as busy, and leaves out an unknown detail', () => {
  const times = { startAt: '2027-01-05T18:00:00.000Z', endAt: '2027-01-05T19:00:00.000Z' }
  const read = friendWeekSchema.parse({
    friend: { friendshipId: 'f', username: null, name: null, image: null },
    timeZone: 'UTC',
    weekStart: '2027-01-03',
    weekEnd: '2027-01-09',
    events: [
      { kind: 'later', title: 'Not to be shown', ...times },
      {
        kind: 'public',
        id: 'e',
        title: 'Walk',
        allDay: false,
        color: null,
        location: null,
        description: null,
        completed: false,
        details: [
          { id: '1', kind: 'later' },
          { id: '2', kind: 'note', text: 'Shoes' },
        ],
        ...times,
      },
    ],
  })
  expect(read.events[0]).toEqual({ kind: 'busy', ...times })
  expect(read.events[1]).toMatchObject({ details: [{ id: '2', kind: 'note', text: 'Shoes' }] })
})

it('accepts, declines and removes in the demo, and answers 404 for what is gone', async () => {
  const demo = createDemoSource({ now: () => NOW, timeZone: 'UTC' })
  const list = async () => {
    const answer = await demo.getFriends()
    if (!answer.ok) throw new Error('no list')
    return answer.data
  }
  const before = await list()
  expect([before.incoming.length, before.outgoing.length]).toEqual([1, 1])
  const asked = before.incoming[0]!.friendshipId
  expect(await demo.acceptFriendRequest(asked)).toMatchObject({ data: { outcome: 'accepted' } })
  expect(await demo.acceptFriendRequest(asked)).toMatchObject({ data: { outcome: 'unchanged' } })
  expect((await list()).friends).toHaveLength(before.friends.length + 1)
  expect(await demo.declineFriendRequest(asked)).toMatchObject({ error: { status: 404 } })

  const first = before.friends[0]!.friendshipId
  const week = await demo.getFriendWeek(first, WEEK)
  if (!week.ok) throw new Error('no week')
  expect(friendWeekSchema.parse(week.data)).toEqual(week.data)
  expect(week.data).toMatchObject({ weekStart: '2027-01-03', weekEnd: '2027-01-09' })
  const kinds = week.data.events.flatMap((e) =>
    e.kind === 'busy' ? ['busy'] : [e.allDay ? 'allDay' : 'timed', ...e.details.map((d) => d.kind)],
  )
  expect(new Set(kinds)).toEqual(
    new Set(['busy', 'allDay', 'timed', 'note', 'checklist', 'link', 'exercise']),
  )

  expect(await demo.removeFriend(first)).toMatchObject({ data: { outcome: 'removed' } })
  expect(await demo.removeFriend(first)).toMatchObject({ error: { status: 404 } })
  expect(await demo.getFriendWeek(first, WEEK)).toMatchObject({ error: { status: 404 } })
})

it('declines a request in the demo', async () => {
  const demo = createDemoSource({ now: () => NOW, timeZone: 'UTC' })
  const answer = await demo.getFriends()
  if (!answer.ok) throw new Error('no list')
  const asked = answer.data.incoming[0]!.friendshipId
  expect(await demo.declineFriendRequest(asked)).toMatchObject({ data: { outcome: 'declined' } })
  expect(await demo.getFriends()).toMatchObject({ data: { incoming: [] } })
})
