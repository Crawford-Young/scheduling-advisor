import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#2: the owner's calendar shows a planned session's exercises on
// its chip. This pins that nobody else is sent them: the profile page runs with
// the REAL profile query over stored rows that hold a plan, and the test reads
// everything it returns: the props of every element (what the RSC payload
// carries to the client ones) and the markup the header and the rest draw.

const OWNER = 'owner-1'
const VIEWER = 'viewer-1'

const state = vi.hoisted(() => ({
  viewer: 'viewer-1',
  friends: false,
  rows: [] as Record<string, unknown>[],
}))

vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          // The query leaves `private` rows to SQL, so the stand-in does what its WHERE says.
          const { sql, params } = new PgDialect().sqlToQuery(condition)
          const hidesPrivate = sql.includes('"visibility" <> ') && params.includes('private')
          const rows = state.rows.filter((row) => !hidesPrivate || row.visibility !== 'private')
          // Only the username lookup limits its rows; the week's events are awaited as they are.
          const identity = {
            id: 'owner-1',
            name: 'Ada',
            username: 'ada',
            image: null,
            bio: null,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          }
          return Object.assign(Promise.resolve(rows), {
            limit: async () => [identity],
          })
        },
      }),
    }),
  },
}))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: state.viewer } }) }))
vi.mock('@/server/queries/calendar-prefs', () => ({ getCalendarPrefs: async () => null }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }))
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  StaggerReveal: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/server/queries/friends', () => ({
  getFriendshipBetween: async () =>
    state.friends
      ? { id: 'f-1', requesterId: VIEWER, addresseeId: OWNER, status: 'accepted' }
      : null,
}))
vi.mock('@/server/queries/friend-goals', () => ({
  getFriendGoalProgress: async () => [],
  getFriendGoalPreview: async () => [],
}))
vi.mock('@/components/profile/friend-button', () => ({ FriendButton: () => null }))
vi.mock('@/components/profile/profile-week-view', () => ({ ProfileWeekView: () => null }))

import { ProfileWeekView } from '@/components/profile/profile-week-view'
import ProfilePage from './page'

const TITLE = 'Leg day'
const EXERCISES = ['Squat marker', 'Row marker', 'Swing marker', 'Round marker'] as const
const START = new Date('2026-07-20T09:00:00Z')
const END = new Date('2026-07-20T10:00:00Z')

function planBlock(shared: boolean): Record<string, unknown> {
  const dose = { kind: 'duration', minutes: 5 }
  const [squat, row, swing, round] = EXERCISES
  return {
    id: 'x1',
    kind: 'exercise',
    shared,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Route marker',
          items: [
            { id: 'a', name: squat, dose, cues: [] },
            { id: 'b', name: row, dose, cues: [] },
            {
              id: 'c',
              name: round,
              cues: [],
              dose: { kind: 'circuit', rounds: 3, parts: [{ id: 'p', name: swing, dose }] },
            },
          ],
        },
      ],
    },
  }
}

function stored(visibility: string, shared = false): Record<string, unknown> {
  return {
    id: `evt-${visibility}`,
    userId: OWNER,
    title: TITLE,
    description: null,
    location: null,
    startAt: START,
    endAt: END,
    allDay: false,
    status: 'pending',
    color: null,
    visibility,
    locationVisible: false,
    descriptionVisible: false,
    details: [planBlock(shared)],
  }
}

/** Every prop value in the page's tree, elements nested in props included. */
function propsIn(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(propsIn)
  if (node instanceof Date || typeof node !== 'object' || node === null) return node
  const values = React.isValidElement(node) ? (node.props as object) : node
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, propsIn(value)]))
}

function weekViewProps(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = weekViewProps(child)
      if (found !== null) return found
    }
    return null
  }
  if (!React.isValidElement(node)) return null
  if (node.type === ProfileWeekView) return node.props as Record<string, unknown>
  return weekViewProps((node.props as { children?: unknown }).children)
}

/** All the page sends, as text: every prop in it and the markup it draws. Plus its event list. */
async function sent(as?: string): Promise<{ payload: string; events: unknown }> {
  const page = await ProfilePage({
    params: Promise.resolve({ username: 'ada' }),
    searchParams: Promise.resolve({ week: '2026-07-19', as }),
  })
  const props = weekViewProps(page)
  expect(props).not.toBeNull()
  const markup = renderToStaticMarkup(page)
  // The header is really in what is read, not only the week view.
  expect(markup).toContain('@ada')
  const payload = `${JSON.stringify(propsIn(page))}\n${markup}`
  expect(payload).toContain('"identity"')
  return { payload, events: JSON.parse(JSON.stringify(props)).events }
}

function expectNoPlan(payload: string): void {
  for (const text of [...EXERCISES, 'Route marker', 'subtitle', 'sessionSummaries', '"plan"']) {
    expect(payload, text).not.toContain(text)
  }
}

const BUSY_SHAPE = { kind: 'busy', startAt: START.toISOString(), endAt: END.toISOString() }

beforeEach(() => {
  state.viewer = VIEWER
  state.friends = false
  state.rows = []
})

describe('the profile page payload for a planned session', () => {
  it.each([
    ['a busy session, to a stranger', 'busy', false],
    ['a busy session, to a friend', 'busy', true],
    ['a friends-only session, to a stranger', 'friends', false],
  ])('%s: the time span and nothing else', async (_name, visibility, friends) => {
    state.friends = friends
    // Even with the block's own Shared switch on, a busy span carries none of it.
    state.rows = [stored(visibility, true)]
    const { payload, events } = await sent()
    expect(events).toEqual([{ ...BUSY_SHAPE, id: `evt-${visibility}` }])
    expect(payload).not.toContain(TITLE)
    expectNoPlan(payload)
  })

  it.each([
    ['a public session, to a stranger', 'public', false],
    ['a public session, to a friend', 'public', true],
    ['a friends-only session, to a friend', 'friends', true],
  ])(
    '%s without shared details: its title, never its exercises',
    async (_n, visibility, friends) => {
      state.friends = friends
      state.rows = [stored(visibility)]
      const { payload, events } = await sent()
      expect(events).toEqual([
        expect.objectContaining({ kind: 'public', title: TITLE, details: [] }),
      ])
      expectNoPlan(payload)
    },
  )

  it.each([
    ['a stranger', false],
    ['a friend', true],
  ])('a private session, to %s: nothing at all', async (_name, friends) => {
    state.friends = friends
    state.rows = [stored('private', true)]
    const { payload, events } = await sent()
    expect(events).toEqual([])
    expect(payload).not.toContain(TITLE)
    expectNoPlan(payload)
  })

  it.each([
    ['a public session, to a stranger', 'public', false],
    ['a friends-only session, to a friend', 'friends', true],
  ])(
    '%s with its details hidden: neither them nor its exercises',
    async (_n, visibility, friends) => {
      state.friends = friends
      state.rows = [
        { ...stored(visibility), location: 'Place marker', description: 'Words marker' },
      ]
      const { payload, events } = await sent()
      expect(events).toEqual([
        expect.objectContaining({ title: TITLE, location: null, description: null, details: [] }),
      ])
      expect(payload).not.toContain('Place marker')
      expect(payload).not.toContain('Words marker')
      expectNoPlan(payload)
    },
  )

  it('the owner previewing as a friend is sent what a friend is', async () => {
    state.viewer = OWNER
    state.rows = [stored('friends'), stored('busy', true), stored('private', true)]
    const { payload, events } = await sent('friend')
    expect(events).toEqual([
      expect.objectContaining({ kind: 'public', title: TITLE, details: [] }),
      { ...BUSY_SHAPE, id: 'evt-busy' },
    ])
    expectNoPlan(payload)
  })

  it('a plan the owner shared stays in its shared block, with no chip line beside it', async () => {
    state.friends = true
    state.rows = [stored('friends', true)]
    const { payload, events } = await sent()
    expect(events).toEqual([
      expect.objectContaining({ details: [expect.objectContaining({ kind: 'exercise' })] }),
    ])
    expect(payload).not.toContain('subtitle')
    expect(payload).not.toContain('sessionSummaries')
  })
})
