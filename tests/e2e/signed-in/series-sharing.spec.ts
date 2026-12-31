import { randomUUID } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import type { Locator, Page } from '@playwright/test'
import * as schema from '@/db/schema'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
// Importing it also points the Neon driver at the local shim.
import { createSession, deleteSession, deleteUser } from '../support/database'
import {
  E2E_DATABASE_URL,
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { openAfterFirstLoad } from '../support/first-load'
import { test as base, expect } from '../support/test'

// Sharing changes reach a series' sessions: a series saved on /events with a
// stricter level, or a share switched off, passes that on to every session it
// has. A looser one leaves the upcoming sessions as they are unless the person
// says to share them too. A session made more private by hand stays that way
// through a new time and through "All in series" from the calendar. The unit suites mock the
// database, so the stored rows are proven here. Each test signs in as its own
// fresh user, whose sessions stand whole days from the seeding day (none within
// a day of now), so no test depends on the hour or the weekday it runs at.
const db = drizzle(neon(E2E_DATABASE_URL), { schema })

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTES_PER_HOUR = 60
const START_HOUR = 10
const EDITED_START_HOUR = 9
const WEEKS_PAST_GENERATION_WINDOW = 12
const DAYS_PER_WEEK = 7
const TEST_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const TITLE = 'Evening walk'
const NEW_TITLE = 'Quiet walk'
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

type EventRow = typeof schema.events.$inferSelect

/** Days from the seeding day: two weekly days, a week or more apart from now's own. */
const SESSION_DAYS = {
  pastPending: -5,
  pastCompleted: -4,
  plain: 2,
  fixed: 3,
  checkedIn: 9,
  completedAhead: 10,
  openedByHand: 16,
  hiddenByHand: 17,
} as const
type SessionName = keyof typeof SESSION_DAYS
const SESSION_NAMES = Object.keys(SESSION_DAYS) as SessionName[]
/** The sessions a rule rebuild leaves standing. */
const KEPT_ON_REBUILD: readonly SessionName[] = [
  'pastPending',
  'pastCompleted',
  'fixed',
  'checkedIn',
  'completedAhead',
]

function note(id: string, shared: boolean): DetailBlock {
  return { id, kind: 'note', text: `Text ${id}`, shared }
}
/** The series' blocks: the dialog calls them Note 1 and Note 2. */
const SERIES_BLOCKS = [note('n1', true), note('n2', true)]
/** One session's own list: another order, and a block the series does not have. */
const OWN_ORDER_BLOCKS = [note('own', true), note('n2', true), note('n1', true)]

interface SharingUser {
  readonly id: string
  readonly seriesId: string
  readonly sessions: Readonly<Record<SessionName, string>>
  /** An event of the same user, in no series. */
  readonly oneOffId: string
}

/**
 * A fresh user owning one weekly UTC series, shared with friends in every
 * part, with a session of each kind. The mark sits past the 8-week window, so
 * no page load generates a row.
 */
async function seedSharingUser(): Promise<SharingUser> {
  const id = `e2e-sharing-${randomUUID()}`
  const now = new Date()
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const startOn = (day: number): Date => new Date(midnight + day * DAY_MS + START_HOUR * HOUR_MS)
  const weekdays = [SESSION_DAYS.plain, SESSION_DAYS.fixed].map((day) => startOn(day).getUTCDay())
  const shared = {
    userId: id,
    title: TITLE,
    location: 'Canal path',
    description: 'Two easy laps',
    visibility: 'friends' as const,
    locationVisible: true,
    descriptionVisible: true,
  }
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'E2E Sharing',
    username: `sh_${id.slice(-8)}`,
    firstRunDoneAt: now,
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: now })
  const seriesId = randomUUID()
  await db.insert(schema.eventSeries).values({
    ...shared,
    id: seriesId,
    details: SERIES_BLOCKS,
    timeZone: 'UTC',
    freq: 'weekly',
    weekdays: weekdays.sort((a, b) => a - b),
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: MINUTES_PER_HOUR,
    generatedThrough: new Date(midnight + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS),
  })
  const own: Partial<Record<SessionName, Partial<typeof schema.events.$inferInsert>>> = {
    pastCompleted: { status: 'completed' },
    fixed: { fixed: true, details: OWN_ORDER_BLOCKS },
    completedAhead: { status: 'completed' },
    openedByHand: { visibility: 'public' },
    hiddenByHand: { visibility: 'private' },
  }
  const sessions = Object.fromEntries(SESSION_NAMES.map((name) => [name, randomUUID()])) as Record<
    SessionName,
    string
  >
  const oneOffId = randomUUID()
  const at = (day: number): { startAt: Date; endAt: Date } => ({
    startAt: startOn(day),
    endAt: new Date(startOn(day).getTime() + HOUR_MS),
  })
  await db.insert(schema.events).values([
    ...SESSION_NAMES.map((name) => ({
      ...shared,
      ...at(SESSION_DAYS[name]),
      id: sessions[name],
      seriesId,
      details: SERIES_BLOCKS,
      ...own[name],
    })),
    {
      ...shared,
      ...at(SESSION_DAYS.plain),
      id: oneOffId,
      title: 'One-off',
      details: SERIES_BLOCKS,
    },
  ])
  await db.insert(schema.checkIns).values({
    userId: id,
    eventId: sessions.checkedIn,
    seriesId,
    occurredAt: startOn(SESSION_DAYS.checkedIn),
    results: [{ itemId: 'warm-up', status: 'done' }],
  })
  return { id, seriesId, sessions, oneOffId }
}

const test = base.extend<{ readonly owner: SharingUser }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 800 },
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      testInfo.setTimeout(TEST_TIMEOUT_MS)
      const owner = await seedSharingUser()
      const token = await createSession(owner.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(owner)
      await deleteSession(token)
      await deleteUser(owner.id)
    },
    { auto: true },
  ],
})

/** Every event of the user by id, whole rows, earliest first; two at one time go by id. */
async function rowsOf(owner: SharingUser): Promise<Map<string, EventRow>> {
  const rows = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.userId, owner.id))
    .orderBy(asc(schema.events.startAt), asc(schema.events.id))
  return new Map(rows.map((row) => [row.id, row]))
}

function rowOf(rows: ReadonlyMap<string, EventRow>, id: string): EventRow {
  const row = rows.get(id)
  if (row === undefined) throw new Error(`No event ${id}`)
  return row
}

/** What each named session's `pick` reads, by name. */
function bySession<T>(
  owner: SharingUser,
  rows: ReadonlyMap<string, EventRow>,
  names: readonly SessionName[],
  pick: (row: EventRow) => T,
): Record<string, T> {
  return Object.fromEntries(names.map((name) => [name, pick(rowOf(rows, owner.sessions[name]))]))
}

/** A row without what a sharing change may write. */
function unshared(row: EventRow): Record<string, unknown> {
  return {
    ...row,
    visibility: null,
    locationVisible: null,
    descriptionVisible: null,
    details: row.details.map((block) => ({ ...block, shared: null })),
    updatedAt: null,
  }
}

function sharedFlags(row: EventRow): readonly (readonly [string, boolean])[] {
  return row.details.map((block) => [block.id, block.shared] as const)
}

/** Makes the session already private by hand hide a block too. */
async function hideOneBlockByHand(owner: SharingUser): Promise<void> {
  await db
    .update(schema.events)
    .set({ details: [note('n1', false), note('n2', true)] })
    .where(eq(schema.events.id, owner.sessions.hiddenByHand))
}

/** Opens the series' edit dialog, runs `edit`, and saves it. */
async function editSeries(
  page: Page,
  owner: SharingUser,
  edit: (dialog: Locator) => Promise<void>,
): Promise<void> {
  await page.goto(`/events?edit=${owner.seriesId}`)
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
  await expect(dialog).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await edit(dialog)
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
}

async function pickLevel(page: Page, dialog: Locator, option: string): Promise<void> {
  await dialog.getByRole('combobox', { name: 'Visibility', exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

async function switchOff(dialog: Locator, subject: string): Promise<void> {
  const toggle = dialog.getByRole('button', { name: `Share ${subject}`, exact: true })
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
}

/** Resolves once the series row holds `expected`; its sessions are written with it. */
async function expectSeries(
  owner: SharingUser,
  expected: Partial<typeof schema.eventSeries.$inferSelect>,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const [row] = await db
          .select()
          .from(schema.eventSeries)
          .where(eq(schema.eventSeries.id, owner.seriesId))
        return row
      },
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .toMatchObject(expected)
}

/** Every session on Busy but the one already stricter, which keeps its own level. */
const BUSY_BUT_HIDDEN = Object.fromEntries(
  SESSION_NAMES.map((name) => [name, name === 'hiddenByHand' ? 'private' : 'busy']),
)

test('a stricter level reaches every looser session, past and completed ones included', async ({
  page,
  owner,
}) => {
  const before = await rowsOf(owner)

  await editSeries(page, owner, (dialog) => pickLevel(page, dialog, 'Busy (time only)'))
  await expectSeries(owner, { visibility: 'busy' })

  const after = await rowsOf(owner)
  expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual(BUSY_BUT_HIDDEN)
  // Nothing but sharing is written, and the shares themselves stay on.
  expect([...after.values()].map(unshared)).toEqual([...before.values()].map(unshared))
  expect(bySession(owner, after, SESSION_NAMES, sharedFlags)).toEqual(
    bySession(owner, before, SESSION_NAMES, sharedFlags),
  )
  // A session already stricter, and an event in no series, are not written at all.
  for (const id of [owner.sessions.hiddenByHand, owner.oneOffId]) {
    expect(rowOf(after, id)).toEqual(rowOf(before, id))
  }
})

test('a stricter level saved with a new title reaches the sessions the title leaves alone', async ({
  page,
  owner,
}) => {
  await editSeries(page, owner, async (dialog) => {
    await dialog.getByLabel('Title', { exact: true }).fill(NEW_TITLE)
    await pickLevel(page, dialog, 'Busy (time only)')
  })
  await expectSeries(owner, { visibility: 'busy', title: NEW_TITLE })

  const after = await rowsOf(owner)
  expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual(BUSY_BUT_HIDDEN)
  // The title still reaches upcoming sessions with no check-in alone.
  expect(bySession(owner, after, SESSION_NAMES, (row) => row.title)).toEqual({
    pastPending: TITLE,
    pastCompleted: TITLE,
    plain: NEW_TITLE,
    fixed: NEW_TITLE,
    checkedIn: TITLE,
    completedAhead: TITLE,
    openedByHand: NEW_TITLE,
    hiddenByHand: NEW_TITLE,
  })
})

test('shares switched off reach every session, block by block', async ({ page, owner }) => {
  const before = await rowsOf(owner)

  await editSeries(page, owner, async (dialog) => {
    await switchOff(dialog, 'location')
    await switchOff(dialog, 'description')
    await switchOff(dialog, 'Note 1')
  })
  await expectSeries(owner, {
    locationVisible: false,
    descriptionVisible: false,
    details: [note('n1', false), note('n2', true)],
  })

  const after = await rowsOf(owner)
  expect(
    bySession(owner, after, SESSION_NAMES, (row) => ({
      location: row.locationVisible,
      description: row.descriptionVisible,
      blocks: sharedFlags(row),
    })),
  ).toEqual(
    Object.fromEntries(
      SESSION_NAMES.map((name) => [
        name,
        {
          location: false,
          description: false,
          blocks:
            name === 'fixed'
              ? [
                  ['own', true],
                  ['n2', true],
                  ['n1', false],
                ]
              : [
                  ['n1', false],
                  ['n2', true],
                ],
        },
      ]),
    ),
  )
  // Levels and everything else, block texts and their order included, stand.
  expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual(
    bySession(owner, before, SESSION_NAMES, (row) => row.visibility),
  )
  expect([...after.values()].map(unshared)).toEqual([...before.values()].map(unshared))
  expect(rowOf(after, owner.oneOffId)).toEqual(rowOf(before, owner.oneOffId))
})

test('a stricter level and a share off reach the sessions a new start time keeps', async ({
  page,
  owner,
}) => {
  const before = await rowsOf(owner)

  await editSeries(page, owner, async (dialog) => {
    // Off first: the switches rest while the level shows no details.
    await switchOff(dialog, 'location')
    await switchOff(dialog, 'Note 1')
    await pickLevel(page, dialog, 'Busy (time only)')
    const startHour = dialog.getByRole('spinbutton', { name: 'Start time hour' })
    await startHour.fill(String(EDITED_START_HOUR))
    await startHour.press('Tab')
  })
  await expectSeries(owner, {
    visibility: 'busy',
    locationVisible: false,
    startMinutes: EDITED_START_HOUR * MINUTES_PER_HOUR,
  })

  const after = await rowsOf(owner)
  const ofSeries = [...after.values()].filter((row) => row.seriesId === owner.seriesId)
  const kept = KEPT_ON_REBUILD.map((name) => owner.sessions[name])
  const rebuilt = ofSeries.filter((row) => !kept.includes(row.id))
  expect(rebuilt.length).toBeGreaterThan(0)
  for (const row of rebuilt) expect(row.startAt?.getUTCHours()).toBe(EDITED_START_HOUR)
  expect(bySession(owner, after, KEPT_ON_REBUILD, (row) => row.visibility)).toEqual(
    Object.fromEntries(KEPT_ON_REBUILD.map((name) => [name, 'busy'])),
  )
  // Kept or rebuilt, no session is looser than the series now is.
  for (const row of ofSeries) {
    const label = `${row.startAt?.toISOString()} ${row.status}`
    expect(LEVELS.indexOf(row.visibility), label).toBeGreaterThanOrEqual(LEVELS.indexOf('busy'))
    expect(row.locationVisible, label).toBe(false)
    expect(row.details.find((block) => block.id === 'n1')?.shared, label).toBe(false)
  }
  // The kept ones keep their time and all the rest.
  expect(bySession(owner, after, KEPT_ON_REBUILD, unshared)).toEqual(
    bySession(owner, before, KEPT_ON_REBUILD, unshared),
  )
})

test('a new start time keeps the session made more private by hand that way', async ({
  page,
  owner,
}) => {
  await hideOneBlockByHand(owner)

  await editSeries(page, owner, async (dialog) => {
    const startHour = dialog.getByRole('spinbutton', { name: 'Start time hour' })
    await startHour.fill(String(EDITED_START_HOUR))
    await startHour.press('Tab')
  })
  await expectSeries(owner, { startMinutes: EDITED_START_HOUR * MINUTES_PER_HOUR })

  const after = await rowsOf(owner)
  const kept = KEPT_ON_REBUILD.map((name) => owner.sessions[name])
  const rebuilt = [...after.values()].filter(
    (row) => row.seriesId === owner.seriesId && !kept.includes(row.id),
  )
  const today = new Date()
  const hiddenDay = new Date(
    Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + SESSION_DAYS.hiddenByHand,
      EDITED_START_HOUR,
    ),
  ).toISOString()
  const strict = rebuilt.filter((row) => row.startAt?.toISOString() === hiddenDay)
  expect(strict.map((row) => ({ level: row.visibility, blocks: sharedFlags(row) }))).toEqual([
    {
      level: 'private',
      blocks: [
        ['n1', false],
        ['n2', true],
      ],
    },
  ])
  // Every other new session, the opened-up one's day included, has the series' own.
  const others = rebuilt.filter((row) => !strict.includes(row))
  expect(others.length).toBeGreaterThan(1)
  expect(new Set(others.map((row) => row.visibility))).toEqual(new Set(['friends']))
})

/** The levels before: what every session keeps when the upcoming ones stay as they are. */
const AS_SEEDED: Readonly<Record<SessionName, Visibility>> = {
  pastPending: 'friends',
  pastCompleted: 'friends',
  plain: 'friends',
  fixed: 'friends',
  checkedIn: 'friends',
  completedAhead: 'friends',
  openedByHand: 'public',
  hiddenByHand: 'private',
}

/** The two answers inside `dialog`, "keep" picked, under a question that ends in `asks`. */
async function expectChoice(dialog: Locator, asks: string): Promise<Locator> {
  const choice = dialog.getByRole('radiogroup', { name: asks })
  await expect(choice).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(choice.getByRole('radio', { name: /^Keep them as they are/ })).toBeChecked()
  await expect(choice.getByRole('radio', { name: 'Share them too' })).not.toBeChecked()
  return choice
}

/** Opens the checked-in session from the calendar's day view and saves it as public. */
async function shareSessionWider(page: Page, owner: SharingUser): Promise<Locator> {
  // A day with no other event, so its one chip is the session to edit.
  const day = rowOf(await rowsOf(owner), owner.sessions.checkedIn)
    .startAt!.toISOString()
    .slice(0, 10)
  await openAfterFirstLoad(page, `/calendar?view=day&date=${day}`)
  const region = page.getByRole('region', { name: 'Day calendar' })

  // The day view's chip names the location between the title and the time.
  await region
    .getByRole('button', { name: new RegExp(`^${TITLE}`) })
    .getByText(TITLE, { exact: true })
    .click()
  // The popover's Edit is the library's short form; its Save opens the full dialog.
  const popover = page.getByRole('dialog', { name: TITLE, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  await popover.getByRole('button', { name: 'Save', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await pickLevel(page, dialog, 'Public')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  return page.getByRole('alertdialog', { name: 'This event repeats' })
}

const AT_EVENTS = 'Also show 2 upcoming sessions to anyone who can open your profile?'
const ALL_IN_SERIES =
  'With All in series, also show 3 upcoming sessions to anyone who can open your profile?'

interface HeldCounts {
  /** How many counts are waiting. */
  readonly waiting: () => number
  readonly release: () => void
}

/** Holds every count of the sessions a save would open, until released. */
async function holdOpenedCounts(page: Page): Promise<HeldCounts> {
  let held = 0
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/series/opened-count?*', async (route) => {
    held += 1
    await released
    await route.continue()
  })
  return { waiting: () => held, release: () => release() }
}

/** Where a button stands in the window once nothing moves it any more. */
async function settledBox(button: Locator): Promise<unknown> {
  let last: unknown = null
  await expect(async () => {
    const before = last
    last = await button.boundingBox()
    expect(last).toEqual(before)
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  return last
}

for (const width of [390, 1280]) {
  test.describe(`a series shared more widely, ${width} wide`, () => {
    test.use({ viewport: { width, height: 800 } })

    test('/events keeps the upcoming sessions as they are unless told otherwise', async ({
      page,
      owner,
    }) => {
      const before = await rowsOf(owner)

      await editSeries(page, owner, async (dialog) => {
        await expect(dialog.getByRole('radiogroup', { name: /^Also show/ })).toBeHidden()
        await pickLevel(page, dialog, 'Public')
        await expectChoice(dialog, AT_EVENTS)
      })
      await expectSeries(owner, { visibility: 'public' })

      expect(await rowsOf(owner)).toEqual(before)
    })

    test('/events shares the upcoming sessions at the old level too when asked to', async ({
      page,
      owner,
    }) => {
      const before = await rowsOf(owner)

      await editSeries(page, owner, async (dialog) => {
        await pickLevel(page, dialog, 'Public')
        const choice = await expectChoice(dialog, AT_EVENTS)
        await choice.getByText('Share them too', { exact: true }).click()
        await expect(choice.getByRole('radio', { name: 'Share them too' })).toBeChecked()
      })
      await expectSeries(owner, { visibility: 'public' })

      const after = await rowsOf(owner)
      expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual({
        ...AS_SEEDED,
        plain: 'public',
        checkedIn: 'public',
      })
      expect([...after.values()].map(unshared)).toEqual([...before.values()].map(unshared))
      // Every session but the two it opens, and an event in no series, are not written at all.
      const opened = [owner.sessions.plain, owner.sessions.checkedIn]
      for (const [id, row] of before) {
        if (!opened.includes(id)) expect(rowOf(after, id)).toEqual(row)
      }
    })

    test('/events saves while the count is still out, and keeps the upcoming sessions', async ({
      page,
      owner,
    }) => {
      const before = await rowsOf(owner)
      const counts = await holdOpenedCounts(page)

      await editSeries(page, owner, async (dialog) => {
        await pickLevel(page, dialog, 'Public')
        await expect.poll(counts.waiting).toBeGreaterThan(0)
        await expect(dialog.getByRole('radiogroup', { name: /^Also show/ })).toBeHidden()
      })
      // The dialog has closed on the stored save, and the count is still held.
      await expectSeries(owner, { visibility: 'public' })
      expect(await rowsOf(owner)).toEqual(before)
      counts.release()
    })

    test('Save stays where it is when the question comes', async ({ page, owner }) => {
      const counts = await holdOpenedCounts(page)
      await page.goto(`/events?edit=${owner.seriesId}`)
      const dialog = page.getByRole('dialog', { name: 'Edit series' })
      const save = dialog.getByRole('button', { name: 'Save', exact: true })
      await pickLevel(page, dialog, 'Public')
      await expect.poll(counts.waiting).toBeGreaterThan(0)
      const stood = await settledBox(save)

      counts.release()
      await expectChoice(dialog, AT_EVENTS)
      expect(await settledBox(save)).toEqual(stood)
    })

    test('"All in series" stays where it is when the question comes', async ({ page, owner }) => {
      const counts = await holdOpenedCounts(page)
      const question = await shareSessionWider(page, owner)
      const all = question.getByRole('button', { name: 'All in series' })
      await expect.poll(counts.waiting).toBeGreaterThan(0)
      await expect(question.getByRole('radiogroup')).toBeHidden()
      await expect(question.getByText(/^Until they are counted, /)).toBeVisible()
      const stood = await settledBox(all)

      counts.release()
      await expectChoice(question, ALL_IN_SERIES)
      expect(await settledBox(all)).toEqual(stood)
    })

    test('"All in series" keeps the upcoming sessions when it is pressed before the count', async ({
      page,
      owner,
    }) => {
      const counts = await holdOpenedCounts(page)
      const question = await shareSessionWider(page, owner)
      await expect.poll(counts.waiting).toBeGreaterThan(0)
      await question.getByRole('button', { name: 'All in series' }).click()
      await expectSeries(owner, { visibility: 'public' })

      const after = await rowsOf(owner)
      expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual(AS_SEEDED)
      counts.release()
    })

    test('"All in series" keeps the upcoming sessions as they are unless told otherwise', async ({
      page,
      owner,
    }) => {
      const before = await rowsOf(owner)

      const question = await shareSessionWider(page, owner)
      await expectChoice(question, ALL_IN_SERIES)
      await question.getByRole('button', { name: 'All in series' }).click()
      await expectSeries(owner, { visibility: 'public' })

      const after = await rowsOf(owner)
      expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual(AS_SEEDED)
      expect(bySession(owner, after, SESSION_NAMES, sharedFlags)).toEqual(
        bySession(owner, before, SESSION_NAMES, sharedFlags),
      )
      expect([...after.values()].map(unshared)).toEqual([...before.values()].map(unshared))
    })

    test('"All in series" shares the upcoming sessions at the old level too when asked to', async ({
      page,
      owner,
    }) => {
      const before = await rowsOf(owner)

      const question = await shareSessionWider(page, owner)
      const choice = await expectChoice(question, ALL_IN_SERIES)
      await choice.getByText('Share them too', { exact: true }).click()
      await question.getByRole('button', { name: 'All in series' }).click()
      await expectSeries(owner, { visibility: 'public' })

      const after = await rowsOf(owner)
      expect(bySession(owner, after, SESSION_NAMES, (row) => row.visibility)).toEqual({
        ...AS_SEEDED,
        plain: 'public',
        fixed: 'public',
        checkedIn: 'public',
      })
      expect([...after.values()].map(unshared)).toEqual([...before.values()].map(unshared))
      expect(rowOf(after, owner.oneOffId)).toEqual(rowOf(before, owner.oneOffId))
    })
  })
}
