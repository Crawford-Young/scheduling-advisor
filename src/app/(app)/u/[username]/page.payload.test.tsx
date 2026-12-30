import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#39 slice 5, security review item 3: no field beyond the four
// reaches the client payload. The profile page runs here with the REAL
// friend-goals module over a drizzle stand-in whose rows carry far more than
// the query selects (ids, notes, measure names, target values, an event's
// title, time and visibility), and the test reads what the page would send:
// the props it hands FriendGoals and the markup that server component
// renders, which is what the RSC payload carries for it.

const state = vi.hoisted(() => ({ rows: new Map<string, unknown[][]>() }))

vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: (table: { _: string }) => {
        const queue = state.rows.get(table._) ?? []
        const builder = {
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          then: (resolve: (rows: unknown[]) => unknown) => resolve(queue.shift() ?? []),
        }
        return builder
      },
    }),
  },
}))
vi.mock('@/db/schema', () => {
  const table = (name: string): Record<string, unknown> =>
    new Proxy(
      { _: name },
      { get: (_target, key) => (key === '_' ? name : `${name}.${String(key)}`) },
    )
  return {
    goals: table('goals'),
    goalTargets: table('goalTargets'),
    measures: table('measures'),
    measureEntries: table('measureEntries'),
    friendships: table('friendships'),
    events: table('events'),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  or: (...args: unknown[]) => ({ or: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
  isNull: (col: unknown) => ({ isNull: col }),
  exists: (sub: unknown) => ({ exists: sub }),
  asc: (col: unknown) => col,
  desc: (col: unknown) => col,
  sql: (strings: TemplateStringsArray) => ({ sql: strings.join('?') }),
}))

const VIEWER = 'viewer-1'
const OWNER = 'owner-1'
const OWNER_ZONE = 'Pacific/Chatham'

vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: VIEWER } }) }))
vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefs: async () => null }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))
vi.mock('@/server/queries/user-time-zone', () => ({ getStoredTimeZone: async () => OWNER_ZONE }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }))
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('@/lib/ui', () => ({
  StaggerReveal: ({ children }: { readonly children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/server/queries/profile', () => ({
  getProfileByUsername: async () => ({
    id: OWNER,
    name: 'Ada',
    username: 'ada',
    image: null,
    bio: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isOwner: false,
  }),
  getProfileWeekEvents: async () => [],
  getFriendPreviewWeekEvents: async () => [],
}))
vi.mock('@/server/queries/friends', () => ({
  getFriendshipBetween: async () => ({
    id: 'friendship-1',
    requesterId: VIEWER,
    addresseeId: OWNER,
    status: 'accepted',
  }),
}))
vi.mock('@/components/profile/profile-header', () => ({ ProfileHeader: () => <h1>Ada</h1> }))
vi.mock('@/components/profile/friend-button', () => ({ FriendButton: () => null }))
vi.mock('@/components/profile/profile-week-view', () => ({ ProfileWeekView: () => null }))
vi.mock('@/components/profile/friend-preview-banner', () => ({ FriendPreviewBanner: () => null }))

import { FriendGoals } from '@/components/profile/friend-goals'
import ProfilePage from './page'

const TODAY = '2027-01-20'
const GOAL_ID = '55555555-5555-4555-8555-555555555555'
const TARGET_ID = '66666666-6666-4666-8666-666666666666'
const MEASURE_ID = '77777777-7777-4777-8777-777777777777'
const ENTRY_ID = '88888888-8888-4888-8888-888888888888'
const EVENT_ID = '99999999-9999-4999-8999-999999999999'
const RACE_TITLE = 'Finish the 10k'
const TARGET_DATE = '2027-03-01'

/** Everything the stand-in returns that must never leave the page. */
const SECRETS = {
  goalId: GOAL_ID,
  targetId: TARGET_ID,
  measureId: MEASURE_ID,
  entryId: ENTRY_ID,
  eventId: EVENT_ID,
  eventTitle: 'Riverside 10k, bib 4417',
  eventStart: '2027-02-28T08:30:00.000Z',
  eventVisibility: 'busy-visibility-marker',
  goalNote: 'Doctor said keep it easy',
  measureName: 'Secret distance log',
  targetLabel: 'Sub-50 finish',
  targetValue: '4242.5',
  baseline: '3131.25',
  entryNote: 'Knee hurt after',
  entryValue: '17.75',
  startedOn: '2027-01-03',
} as const

function queueRace(): void {
  state.rows.set('goals', [
    [
      {
        id: GOAL_ID,
        userId: OWNER,
        title: RACE_TITLE,
        kind: 'milestone',
        startedOn: SECRETS.startedOn,
        targetDate: TARGET_DATE,
        shareLevel: 'progress',
        notes: SECRETS.goalNote,
        doneEventId: EVENT_ID,
        // The one bit the query reads from events; the rest is planted.
        doneEventCompleted: true,
        doneEvent: {
          id: EVENT_ID,
          title: SECRETS.eventTitle,
          startAt: new Date(SECRETS.eventStart),
          visibility: SECRETS.eventVisibility,
        },
      },
    ],
  ])
  state.rows.set('goalTargets', [
    [
      {
        id: TARGET_ID,
        goalId: GOAL_ID,
        measureId: MEASURE_ID,
        label: SECRETS.targetLabel,
        kind: 'reach',
        window: 'entry',
        aggregation: 'latest',
        comparator: 'gte',
        value: Number(SECRETS.targetValue),
        valueHi: null,
        baseline: Number(SECRETS.baseline),
        startsOn: null,
        dueOn: null,
      },
    ],
  ])
  state.rows.set('measures', [
    [{ id: MEASURE_ID, name: SECRETS.measureName, dimension: 'distance', freeUnit: null }],
  ])
  state.rows.set('measureEntries', [
    [
      {
        id: ENTRY_ID,
        value: Number(SECRETS.entryValue),
        note: SECRETS.entryNote,
        localDate: '2027-01-19',
        occurredAt: new Date('2027-01-19T12:00:00Z'),
        createdAt: new Date('2027-01-19T12:00:00Z'),
      },
    ],
  ])
}

/** The FriendGoals element in the page's tree, as the page builds it. */
function friendGoalsElement(node: unknown): React.ReactElement<{ goals: unknown }> | null {
  if (!React.isValidElement(node)) {
    if (!Array.isArray(node)) return null
    for (const child of node) {
      const found = friendGoalsElement(child)
      if (found !== null) return found
    }
    return null
  }
  if (node.type === FriendGoals) return node as React.ReactElement<{ goals: unknown }>
  return friendGoalsElement((node.props as { children?: unknown }).children)
}

beforeEach(() => {
  state.rows.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${TODAY}T15:00:00Z`))
})

describe('the profile page payload for a friend', () => {
  it('hands FriendGoals exactly the four fields per goal', async () => {
    queueRace()
    const page = await ProfilePage({
      params: Promise.resolve({ username: 'ada' }),
      searchParams: Promise.resolve({}),
    })
    const element = friendGoalsElement(page)
    expect(element).not.toBeNull()
    expect(Object.keys(element!.props)).toEqual(['goals'])
    expect(JSON.parse(JSON.stringify(element!.props.goals))).toEqual([
      { title: RACE_TITLE, status: 'Achieved', progressPercent: 100, targetDate: TARGET_DATE },
    ])
  })

  it('carries none of the goal, measure, target, entry or event data the rows held', async () => {
    queueRace()
    const page = await ProfilePage({
      params: Promise.resolve({ username: 'ada' }),
      searchParams: Promise.resolve({}),
    })
    const payload = `${JSON.stringify(friendGoalsElement(page)!.props)}\n${renderToStaticMarkup(page)}`
    expect(payload).toContain(RACE_TITLE)
    expect(payload).toContain('Achieved')
    expect(payload).toContain('Target date: Mar 1, 2027')
    for (const [name, secret] of Object.entries(SECRETS)) {
      expect(payload, name).not.toContain(secret)
    }
    expect(payload).not.toContain(OWNER_ZONE)
    // Field names as well as values: no id, note, measure, target or event key.
    for (const key of [
      '"id"',
      'note',
      'measure',
      'target"',
      'doneEvent',
      'visibility',
      'startAt',
    ]) {
      expect(payload, key).not.toContain(key)
    }
  })
})
