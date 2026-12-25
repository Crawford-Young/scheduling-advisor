import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Every batch that writes one person's calendar rows (sign-ins, connections, import
// calendars and links, Google's or Outlook's) takes its turn
// (src/server/person-lock.ts), the deletion of the account included. Only the Google read client is mocked. The pairs of
// connection writes are in connections.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/redis', () => ({ redis: { set: async () => 'OK', eval: async () => 1 } }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(async () => []),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(async () => []),
  listGoogleInstances: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  connections,
  events,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { storedCalendarId } from '@/lib/calendar-provider'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { DESELECTED_ETAG } from '@/lib/google-import'
import { encryptToken } from '@/lib/token-crypto'
import { deleteAccountRows } from '@/server/account-delete/rows'
import { authAdapter } from '@/server/auth-adapter'
import {
  deleteOutlookConnection,
  dropGoogleGrants,
  forgetGoogleConnection,
  saveConnection,
} from '@/server/connections/store'
import {
  disconnectImport,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import { resetDatabase } from '../e2e/support/database'
import { recordRefused, restoreFetch } from './support/race'
import { sideBySide } from './support/side-by-side'

const OWNER = '93000000-0000-4000-8000-000000000641'
const IDENTITY_SCOPE = 'openid email profile'
const CONNECTED_SCOPE = `${IDENTITY_SCOPE} https://www.googleapis.com/auth/calendar.events.owned`
const NOW = new Date('2027-01-05T12:00:00Z')
const SELECTED = 'selected@example.test'
const DESELECTED = 'deselected@example.test'
const OUTLOOK = storedCalendarId('outlook', 'calendar')
const DEADLOCK = '40P01'
const ROUNDS = 40
const MOST_EVENTS = 40
const DELETION_SHARE = 0.4

const TABLES = { accounts, connections, events, googleEventLinks, googleImportCalendars }

/**
 * A selected and a deselected Google calendar, and a selected Outlook one, with
 * `count` imported events in each, and a fallback master.
 */
async function seedImport(count = 1): Promise<void> {
  const calendar = { userId: OWNER, summary: 'Calendar', accessRole: 'owner' } as const
  await db.insert(googleImportCalendars).values([
    { ...calendar, calendarId: SELECTED, selected: true },
    { ...calendar, calendarId: DESELECTED },
    { ...calendar, calendarId: OUTLOOK, selected: true },
  ])
  const rows = await db
    .insert(events)
    .values(
      Array.from({ length: 3 * count }, () => ({
        userId: OWNER,
        title: 'Imported',
        startAt: new Date('2030-01-01T10:00:00Z'),
        endAt: new Date('2030-01-01T11:00:00Z'),
      })),
    )
    .returning({ id: events.id })
  await db.insert(googleEventLinks).values([
    { userId: OWNER, calendarId: SELECTED, googleEventId: 'master', kind: 'fallback', etag: 'x' },
    ...rows.map(({ id }, n) => ({
      userId: OWNER,
      googleEventId: `event-${n}`,
      kind: 'event' as const,
      eventId: id,
      ...(n < count || n >= 2 * count
        ? { calendarId: n < count ? SELECTED : OUTLOOK, etag: 'x' }
        : {
            calendarId: DESELECTED,
            etag: DESELECTED_ETAG,
            state: 'detached' as const,
            releasedAt: NOW,
          }),
    })),
  ])
}

async function seedSignIns(): Promise<void> {
  const signIn = { userId: OWNER, type: 'oidc', provider: 'google' } as const
  await db.insert(accounts).values([
    {
      ...signIn,
      providerAccountId: 'google-a',
      scope: CONNECTED_SCOPE,
      refresh_token: encryptToken('rt-a'),
    },
    { ...signIn, providerAccountId: 'google-b', scope: IDENTITY_SCOPE },
  ])
}

const signsInAgain = () =>
  syncGoogleAccount({
    provider: 'google',
    providerAccountId: 'google-b',
    type: 'oidc',
    access_token: 'new-at',
    refresh_token: 'new-rt',
    scope: CONNECTED_SCOPE,
  })

const connects = () =>
  saveConnection({
    userId: OWNER,
    provider: 'google',
    providerAccountId: 'google-c',
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: null,
    scopes: CONNECTED_SCOPE,
  })

const connectsOutlook = () =>
  saveConnection({
    userId: OWNER,
    provider: 'outlook',
    providerAccountId: 'outlook-a',
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: null,
    scopes: 'https://graph.microsoft.com/Calendars.Read',
  })

const linksSignIn = async () =>
  authAdapter.linkAccount!({
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: 'google-d',
    scope: IDENTITY_SCOPE,
  })

const syncs = () => syncGoogleCalendar(OWNER, SELECTED, NOW)
const keeps = () => disconnectImport(OWNER, 'keep', NOW)
const removes = () => disconnectImport(OWNER, 'remove', NOW)
const keepsOutlook = () => disconnectImport(OWNER, 'keep', NOW, 'outlook')
const removesOutlook = () => disconnectImport(OWNER, 'remove', NOW, 'outlook')
const restores = () => restoreImport(OWNER, SELECTED, NOW)
const selects = () => setImportCalendarSelected(OWNER, DESELECTED, true, NOW)
const deselects = () => setImportCalendarSelected(OWNER, SELECTED, false, NOW)

/** How many rows the person still has, by table. */
async function rowsLeft(): Promise<Record<string, number>> {
  const counts = await Promise.all(
    Object.entries(TABLES).map(
      async ([name, table]) => [name, await db.$count(table, eq(table.userId, OWNER))] as const,
    ),
  )
  return Object.fromEntries(counts)
}

const NO_ROWS = Object.fromEntries(Object.keys(TABLES).map((name) => [name, 0]))

async function newOwner(): Promise<void> {
  await db.delete(users).where(eq(users.id, OWNER))
  await db.insert(users).values({ id: OWNER, email: 'pg-google-rows@example.test' })
}

beforeAll(resetDatabase)

beforeEach(async () => {
  await newOwner()
  read.listGoogleEvents.mockResolvedValue({
    kind: 'events',
    events: [
      {
        id: 'new-event',
        etag: '"1"',
        status: 'confirmed',
        summary: 'New',
        start: { dateTime: '2027-01-07T10:00:00Z' },
        end: { dateTime: '2027-01-07T11:00:00Z' },
      },
    ],
    nextSyncToken: 'token-1',
  })
})

afterEach(restoreFetch)

const CALENDARS = 'update "google_import_calendars"'
const LINKS = 'update "google_event_links"'
const RESTORE = { request: 'delete from "google_event_links"', after: LINKS }

describe('an import write and the deletion of the account', () => {
  it.each([
    ['a disconnect that keeps the rows', { request: CALENDARS }, keeps],
    ['a disconnect that removes the rows', { request: CALENDARS }, removes],
    ['an Outlook disconnect that keeps the rows', { request: CALENDARS }, keepsOutlook],
    ['an Outlook disconnect that removes the rows', { request: CALENDARS }, removesOutlook],
    ['a deselect', { request: CALENDARS }, deselects],
    ['a select', { request: CALENDARS }, selects],
    ['a restore', RESTORE, restores],
    ['a sync', { request: 'with "guard"' }, syncs],
  ])('%s: both finish', async (_case, held, write) => {
    await seedImport()
    const { one, other, refused } = await sideBySide(held, write as () => Promise<unknown>, () =>
      deleteAccountRows(OWNER),
    )
    expect(refused).toEqual([])
    expect(one.status).toBe('fulfilled')
    expect(other).toEqual({ status: 'fulfilled', value: true })
    expect(await rowsLeft()).toEqual(NO_ROWS)
  })
})

describe('a restore', () => {
  it.each([
    ['a disconnect’s import step', keeps],
    ['a reconnect through a second sign-in', signsInAgain],
  ])('and %s both finish', async (_case, second) => {
    await seedImport()
    await seedSignIns()
    const { one, other, refused } = await sideBySide(RESTORE, restores, second)
    expect(refused).toEqual([])
    expect([one.status, other.status]).toEqual(['fulfilled', 'fulfilled'])
  })
})

describe('a sync that waited for a deselect', () => {
  it('loses its lease and writes nothing', async () => {
    await seedImport()
    const before = await rowsLeft()
    const { one, other, refused } = await sideBySide(
      { request: 'select "id" from "users"' },
      deselects,
      syncs,
    )
    expect(one.status).toBe('fulfilled')
    expect(other).toEqual({ status: 'fulfilled', value: { kind: 'lost-lease' } })
    // The lease guard's own refusal, which rolls the batch back.
    expect(refused).toEqual(['22012'])
    expect(await rowsLeft()).toEqual(before)
  })
})

/** A small seeded generator of numbers in [0, 1) (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

describe('every write at once', () => {
  // The seed picks each round's rows and order; how the writes meet is Postgres' own.
  it('takes turns, in any order', async () => {
    const seed = Math.floor(Math.random() * 2 ** 31)
    const random = randomFrom(seed)
    const refused = recordRefused()
    for (let round = 0; round < ROUNDS; round += 1) {
      await newOwner()
      await seedImport(1 + Math.floor(random() * MOST_EVENTS))
      if (random() < 0.5) await seedSignIns()
      else if (random() < 0.5) await connects()
      const deletes = random() < DELETION_SHARE
      const writes: readonly (() => Promise<unknown>)[] = [
        connects,
        signsInAgain,
        linksSignIn as () => Promise<unknown>,
        () => dropGoogleGrants(OWNER),
        () => forgetGoogleConnection(OWNER),
        connectsOutlook,
        () => deleteOutlookConnection(OWNER),
        keeps,
        removes,
        keepsOutlook,
        removesOutlook,
        restores,
        selects,
        deselects,
        syncs,
        ...(deletes ? [() => deleteAccountRows(OWNER)] : []),
      ]
      const inOrder = writes
        .map((write) => ({ write, at: random() }))
        .sort((a, b) => a.at - b.at)
        .map(({ write }) => write)
      await Promise.allSettled(inOrder.map((write) => write()))

      const played = `seed ${seed}, round ${round}`
      expect(refused, played).not.toContain(DEADLOCK)
      if (deletes) expect(await rowsLeft(), played).toEqual(NO_ROWS)
    }
  })
})
