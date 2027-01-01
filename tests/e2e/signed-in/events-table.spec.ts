import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { SERIES_EVENTS_FIRST, SERIES_EVENTS_STEP } from '@/lib/events-view'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { waitForHydration } from '../support/hydration'
import {
  EVENTS_TABLE_ONE_OFFS,
  EVENTS_TABLE_PAST_TITLES,
  EVENTS_TABLE_TITLES,
  MERGE_PAIR_TITLES,
  createSession,
  deleteSession,
  deleteUser,
  eventsTableOneOffTitle,
  executeRaw,
  seedEventsTableUser,
  seedMergePair,
  seedRowPatterns,
  seriesDaysAndTracking,
  trackedFlags,
  type EventsTableUser,
  type RowPattern,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { waitForFirstLoadSettled } from '../support/first-load'

// cybond-specs#30, #53, #802: /events lists every series and one-off in one
// scrolling list of three groups (Recurring, Upcoming, Past), each under an h2
// toggle naming its count, with search, Type,
// Tracking and Sort controls and a per-entry track switch. Upcoming shows its
// first 10 entries and a button for the rest. Search, filters, the sort and
// an open Past live in the URL; Recurring and Upcoming remember being closed
// on the device. Each test signs
// in as its OWN fresh user (`seedEventsTableUser`: 21 upcoming, 3 recurring,
// 4 past), so a toggle never touches rows another spec reads and the counts
// are exact. Every entry renders once, at every width.
const test = base.extend<{ readonly eventsUser: EventsTableUser }>({
  timezoneId: E2E_TIMEZONE,
  eventsUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedEventsTableUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

test.beforeEach(() => {
  // Fixture seeding, a cold route and hydration all share the test budget.
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

const PHONE_HEIGHT = 812
const PHONE = { width: 375, height: PHONE_HEIGHT } as const
// Narrow Android, iPhone mini/SE-class and Plus/Max-class widths, all below `sm`.
const PHONE_WIDTHS = [320, 375, 414] as const
const DESKTOP = { width: 1280, height: 800 } as const
// A phone width, short enough that the merge picks scroll inside the dialog.
const SHORT_PHONE = { width: 390, height: 400 } as const
// The least space between two buttons stacked in a dialog's footer on a phone.
const STACKED_BUTTON_GAP_PX = 8
const TABLET = { width: 834, height: 1112 } as const
const SMALL_LAPTOP = { width: 1024, height: 768 } as const
const MIN_TITLE_PX = 120
// The laptop width the uneven two-line rows were reported at (cybond-specs#53).
const LAPTOP = { width: 1512, height: 749 } as const
const MIN_TAP_PX = 44
/** One line of an entry: its 44px targets and the divider. */
const MAX_ENTRY_PX = 48
/** One line of title text. */
const MAX_LINE_PX = 24
const MIN_ROWS_IN_VIEW = 10
const EXTRA_SERIES = 10
const DENSE_PHONE = { width: 390, height: 844 } as const
/** A phone's dot sits right after the chevron's icon. */
const MAX_DOT_INSET_PX = 28
// A 44px box can measure 43.9999 after fractional layout; that is not a smaller target.
const LAYOUT_ROUNDING_PX = 0.01
const THEMES = ['light', 'dark'] as const
const RECURRING_TITLES = [
  EVENTS_TABLE_TITLES.mobility,
  EVENTS_TABLE_TITLES.standup,
  EVENTS_TABLE_TITLES.reading,
]
const PAST_TITLES = [
  EVENTS_TABLE_PAST_TITLES.early,
  EVENTS_TABLE_PAST_TITLES.checkup,
  EVENTS_TABLE_PAST_TITLES.swap,
  EVENTS_TABLE_PAST_TITLES.course,
]
// The three past one-offs: everything in Past but the ended series.
const PAST_ONE_OFFS = PAST_TITLES.length - 1
const SEARCH_MATCHES = ['One-off 20', 'One-off 21']
// Upcoming's entries before its "Show N more" button.
const FIRST_UPCOMING_ROWS = 10
const RECURRING_BY_NAME = [
  EVENTS_TABLE_TITLES.reading,
  EVENTS_TABLE_TITLES.mobility,
  EVENTS_TABLE_TITLES.standup,
]
const PAST_BY_NAME = [
  EVENTS_TABLE_PAST_TITLES.checkup,
  EVENTS_TABLE_PAST_TITLES.swap,
  EVENTS_TABLE_PAST_TITLES.early,
  EVENTS_TABLE_PAST_TITLES.course,
]
// Made-up titles that wrap to two lines on a laptop-width row, one led by an emoji.
// Long enough to wrap whatever width the machine's fonts give it.
const LONG_EMOJI_TITLE =
  '🚲 Pick up the replacement bicycle parts from the repair shop before it closes for the weekend'
const LONG_TITLE =
  'Return the borrowed camping stove and the folding chairs to the neighbours across the road'
// Whole-pixel layout can leave a line a pixel off centre; the fault measured 25px above, 16 below.
const CENTRED_TOLERANCE_PX = 2
const HOUR_MS = 3_600_000
const GROUP_STORAGE_PREFIX = 'events-group-'
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// The first paint of a cold route can take far longer than the 5s default under parallel load.
const PAGE_READY_TIMEOUT_MS = 30_000
// Each hydration probe waits this long for the URL before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000
// Short enough that Upcoming's heading starts out of sight.
const SHORT_DESKTOP = { width: 1280, height: 360 } as const

type GroupName = 'Upcoming' | 'Recurring' | 'Past'

/** The list's group headings (an h2 holding its toggle), in page order. */
function groupHeadings(page: Page): Locator {
  return page.locator('h2:has(> button[aria-expanded])')
}

/** The shown groups, in page order, by their toggles' accessible names ("<group>, <count>"). */
async function expectGroups(page: Page, names: readonly string[]): Promise<void> {
  const toggles = groupHeadings(page).getByRole('button')
  await expect(toggles).toHaveCount(names.length)
  for (const [index, name] of names.entries()) {
    await expect(toggles.nth(index)).toHaveAccessibleName(name)
  }
}

/** A group's h2 toggle, named "<group>, <count>". */
function toggle(page: Page, group: GroupName): Locator {
  return groupHeadings(page).getByRole('button', { name: new RegExp(`^${group}, \\d+$`) })
}

/** A group's entries: the list its toggle names. */
function entries(page: Page, group: GroupName): Locator {
  return page.getByRole('list', { name: new RegExp(`^${group}, \\d+$`) }).locator(':scope > li')
}

/** The titles of a group's entries, in order. */
function titlesOf(page: Page, group: GroupName): Locator {
  return entries(page, group).getByRole('heading', { level: 3 })
}

/** The entry headed `title`, in whichever group holds it. */
function entry(page: Page, title: string): Locator {
  return page
    .locator('li')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) })
}

async function openEvents(page: Page, path = '/events'): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible({
    timeout: PAGE_READY_TIMEOUT_MS,
  })
  // The group toggles are client components: a press before React wires them is lost.
  await waitForHydration(page, 'h2 > button[aria-expanded]')
  // A first load refreshes once for the time zone, and that commit writes the
  // page's own address back: a jump made before it loses its hash.
  // The refresh may still be on its way, so the test's own budget bounds it.
  await waitForFirstLoadSettled(page, COLD_ROUTE_TIMEOUT_MS)
}

/** Picks a toolbar Select option, retried until hydration makes the trigger live. */
async function choose(page: Page, filter: string, option: string, url: RegExp): Promise<void> {
  await expect(async () => {
    await page.getByRole('combobox', { name: filter }).click()
    await page.getByRole('option', { name: option, exact: true }).click()
    await expect(page).toHaveURL(url, { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

/** Presses a group toggle until it reads `expanded`: a press before hydration does nothing. */
async function press(page: Page, group: GroupName, expanded: boolean): Promise<void> {
  await expect(async () => {
    await toggle(page, group).click()
    await expect(toggle(page, group)).toHaveAttribute('aria-expanded', String(expanded), {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

/** The filter triggers whose shown value is cut off (by its own box or one inside it). */
async function clippedFilters(page: Page): Promise<readonly string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('button[role="combobox"][aria-label]')]
      .filter((trigger) =>
        [...trigger.querySelectorAll('span')].some(
          // The library clamps the value to one line, so a cut can show as height too.
          (span) =>
            span.clientWidth > 0 &&
            (span.scrollWidth > span.clientWidth || span.scrollHeight > span.clientHeight),
        ),
      )
      .map((trigger) => trigger.getAttribute('aria-label') ?? ''),
  )
}

/** Whether the document and `main` both fit their width (no sideways scroll). */
async function fitsWidth(page: Page): Promise<readonly boolean[]> {
  return page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el ? el.scrollWidth <= el.clientWidth : false,
    ),
  )
}

/** Adds one-offs to the user's Upcoming, an hour apart from an hour from now, so they lead it. */
async function addUpcomingOneOffs(userId: string, titles: readonly string[]): Promise<void> {
  const half = HOUR_MS / 2
  const values = titles.map((title, index) => {
    const start = Date.now() + (index + 1) * HOUR_MS
    const quoted = title.replaceAll("'", "''")
    return `('${userId}', '${quoted}', '${new Date(start).toISOString()}', '${new Date(start + half).toISOString()}')`
  })
  await executeRaw(
    `insert into events (user_id, title, start_at, end_at) values ${values.join(', ')}`,
  )
}

/** How the entry `title`'s heading sits in its entry, and whether its text is cut. */
async function titleFit(
  page: Page,
  title: string,
): Promise<{
  readonly height: number
  readonly cut: boolean
  /** From the entry's top to the heading, and from the heading to the entry's divider. */
  readonly above: number
  readonly below: number
}> {
  return entry(page, title).evaluate((item) => {
    const heading = item.querySelector('h3')!
    const text = heading.getBoundingClientRect()
    const outer = item.getBoundingClientRect()
    return {
      height: text.height,
      cut: heading.scrollWidth > heading.clientWidth,
      above: text.top - outer.top,
      below: outer.bottom - parseFloat(getComputedStyle(item).borderBottomWidth) - text.bottom,
    }
  })
}

/** Daily series with long names, each with a session tomorrow, beside the seeded three. */
async function addSeries(userId: string, count: number): Promise<void> {
  const start = new Date(Date.now() + 24 * HOUR_MS).toISOString()
  const end = new Date(Date.now() + 25 * HOUR_MS).toISOString()
  const names = Array.from({ length: count }, (_, index) => `'${index + 1}. ${LONG_TITLE}'`)
  await executeRaw(
    `with added as (
       insert into event_series
         (user_id, title, time_zone, generated_through, freq, start_minutes, duration_min)
       select '${userId}', title, 'UTC', now() + interval '70 days', 'daily', 540, 30
       from unnest(array[${names.join(', ')}]) as title
       returning id, title
     )
     insert into events (user_id, series_id, title, start_at, end_at)
     select '${userId}', id, title, '${start}', '${end}' from added`,
  )
}

/** Asserts `target` lies wholly inside the viewport's width and is at least 44px both ways. */
async function expectTapTargetInView(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox()
  const width = page.viewportSize()?.width ?? 0
  expect(box).not.toBeNull()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(width)
  expect(box!.width).toBeGreaterThanOrEqual(MIN_TAP_PX - LAYOUT_ROUNDING_PX)
  expect(box!.height).toBeGreaterThanOrEqual(MIN_TAP_PX - LAYOUT_ROUNDING_PX)
}

test('lists Recurring, Upcoming and Past under toggles naming their counts', async ({ page }) => {
  await openEvents(page)
  await expectGroups(page, [
    `Recurring, ${RECURRING_TITLES.length}`,
    `Upcoming, ${EVENTS_TABLE_ONE_OFFS}`,
    `Past, ${PAST_TITLES.length}`,
  ])
  await expect(toggle(page, 'Upcoming')).toHaveAccessibleName(`Upcoming, ${EVENTS_TABLE_ONE_OFFS}`)
  // The toggle's label names its heading too, so heading navigation reads the count.
  await expect(
    page.getByRole('heading', {
      level: 2,
      name: `Upcoming, ${EVENTS_TABLE_ONE_OFFS}`,
      exact: true,
    }),
  ).toBeVisible()
  await expect(toggle(page, 'Upcoming')).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle(page, 'Recurring')).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle(page, 'Past')).toHaveAttribute('aria-expanded', 'false')

  // Recurring by next session (all next Monday: 07:00, 09:30, 21:00);
  // Upcoming soonest first, its first 10 only; Past's rows are not read while it is closed.
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
  await expect(entries(page, 'Upcoming')).toHaveCount(FIRST_UPCOMING_ROWS)
  await expect(titlesOf(page, 'Upcoming').first()).toHaveText(eventsTableOneOffTitle(1))
  await expect(titlesOf(page, 'Upcoming').last()).toHaveText(
    eventsTableOneOffTitle(FIRST_UPCOMING_ROWS),
  )
  await expect(entries(page, 'Past')).toHaveCount(0)
  for (const title of PAST_TITLES) await expect(entry(page, title)).toHaveCount(0)
  // Every entry once: no second layout hidden at this width.
  await expect(
    page.getByRole('heading', { level: 3, name: eventsTableOneOffTitle(1), exact: true }),
  ).toHaveCount(1)
})

test('Upcoming shows its first 10, and a button says how many more it holds', async ({ page }) => {
  await openEvents(page)
  const more = page.getByRole('button', {
    name: `Show ${EVENTS_TABLE_ONE_OFFS - FIRST_UPCOMING_ROWS} more`,
  })
  await expect(async () => {
    await more.click()
    await expect(entries(page, 'Upcoming')).toHaveCount(EVENTS_TABLE_ONE_OFFS, {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
  await expect(more).toHaveCount(0)
  await expect(titlesOf(page, 'Upcoming').last()).toHaveText(
    eventsTableOneOffTitle(EVENTS_TABLE_ONE_OFFS),
  )
  // Focus lands on the first entry revealed, where the button was.
  await expect(
    entry(page, eventsTableOneOffTitle(FIRST_UPCOMING_ROWS + 1)).locator(':focus'),
  ).toHaveCount(1)
})

test('the Type choice narrows the list to one kind, and Past alone', async ({ page }) => {
  await openEvents(page)
  await choose(page, 'Type', 'Recurring', /[?&]type=repeating$/)
  await expectGroups(page, [`Recurring, ${RECURRING_TITLES.length}`, 'Past, 1'])

  await choose(page, 'Type', 'Past', /\/events\?type=past$/)
  await expectGroups(page, [`Past, ${PAST_TITLES.length}`])
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
  await press(page, 'Past', false)
  await press(page, 'Past', true)
  await expect(page).toHaveURL(/\/events\?type=past$/)

  await choose(page, 'Type', 'All events', /\/events$/)
  await expect(toggle(page, 'Past')).toHaveAttribute('aria-expanded', 'false')
})

test('an old #events- address still lands on its group', async ({ page }) => {
  await page.setViewportSize(SHORT_DESKTOP)
  await openEvents(page, '/events#events-upcoming')
  await expect(toggle(page, 'Upcoming')).toBeInViewport()
})

test('sorts each group by name from the toolbar, kept in the URL', async ({ page }) => {
  await openEvents(page, '/events?past=1')
  await choose(page, 'Sort', 'Name', /[?&]sort=name&past=1$/)
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_BY_NAME)
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_BY_NAME)
  // The groups keep their order; only the entries inside them move.
  await expectGroups(page, [
    `Recurring, ${RECURRING_TITLES.length}`,
    `Upcoming, ${EVENTS_TABLE_ONE_OFFS}`,
    `Past, ${PAST_TITLES.length}`,
  ])

  await page.reload()
  await expect(page.getByRole('combobox', { name: 'Sort' })).toHaveText('Sort: Name')
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_BY_NAME)

  await choose(page, 'Sort', 'Date', /\/events\?past=1$/)
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
})

test('a group closes and opens in place, remembered on this device', async ({ page }) => {
  await openEvents(page)
  const stored = (): Promise<string | null> =>
    page.evaluate((key) => window.localStorage.getItem(key), `${GROUP_STORAGE_PREFIX}recurring`)

  await press(page, 'Recurring', false)
  await expect(entries(page, 'Recurring').first()).toBeHidden()
  await expect(page).toHaveURL(/\/events$/)
  expect(await stored()).toBe('closed')

  await page.reload()
  await expect(toggle(page, 'Recurring')).toHaveAttribute('aria-expanded', 'false')
  await expect(entries(page, 'Recurring').first()).toBeHidden()
  await expect(entries(page, 'Upcoming').first()).toBeVisible()

  // By keyboard: the toggle is a button in the tab order.
  await toggle(page, 'Recurring').focus()
  await page.keyboard.press('Enter')
  await expect(toggle(page, 'Recurring')).toHaveAttribute('aria-expanded', 'true')
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
  expect(await stored()).toBeNull()
})

test('Past opens into the URL, latest first, and closes again', async ({ page }) => {
  await openEvents(page)
  await press(page, 'Past', true)
  await expect(page).toHaveURL(/\/events\?past=1$/)
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)

  await page.reload()
  await expect(toggle(page, 'Past')).toHaveAttribute('aria-expanded', 'true')
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)

  await press(page, 'Past', false)
  await expect(page).toHaveURL(/\/events$/)
  await expect(entries(page, 'Past').first()).toBeHidden()
})

test('searches titles across the groups once typing pauses', async ({ page }) => {
  await openEvents(page, '/events?past=1')
  const search = page.getByRole('searchbox', { name: 'Search events' })
  await expect(async () => {
    await search.fill('one-off 2')
    await expect(page).toHaveURL(/[?&]q=one-off(\+|%20)2&past=1$/, {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
  await expect(titlesOf(page, 'Upcoming')).toHaveText(SEARCH_MATCHES)
  // A group with no match is not shown at all.
  await expectGroups(page, [`Upcoming, ${SEARCH_MATCHES.length}`])

  await search.fill('swap')
  await expectGroups(page, ['Past, 1'])
  await expect(titlesOf(page, 'Past')).toHaveText([EVENTS_TABLE_PAST_TITLES.swap])

  await search.fill('no such event')
  await expect(page.getByText('No events match this search and filters.')).toBeVisible()
  await page.getByRole('link', { name: 'Clear filters' }).click()
  // Clearing keeps Past open.
  await expect(page).toHaveURL(/\/events\?past=1$/)
  await expect(search).toHaveValue('')
  await expect(entries(page, 'Upcoming')).toHaveCount(FIRST_UPCOMING_ROWS)
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
})

test('filters by type and by tracking across the groups', async ({ page }) => {
  await openEvents(page, '/events?past=1')
  await choose(page, 'Type', 'Recurring', /[?&]type=repeating&past=1$/)
  await expectGroups(page, [`Recurring, ${RECURRING_TITLES.length}`, 'Past, 1'])
  await expect(titlesOf(page, 'Past')).toHaveText([EVENTS_TABLE_PAST_TITLES.course])

  await choose(page, 'Tracking', 'Not tracked', /[?&]type=repeating&tracking=untracked&past=1$/)
  await expect(titlesOf(page, 'Recurring')).toHaveText([EVENTS_TABLE_TITLES.standup])

  await choose(page, 'Type', 'One-off', /[?&]type=one-off&tracking=untracked&past=1$/)
  await expectGroups(page, [`Upcoming, ${EVENTS_TABLE_ONE_OFFS}`, `Past, ${PAST_ONE_OFFS}`])

  await choose(page, 'Tracking', 'Tracked', /[?&]type=one-off&tracking=tracked&past=1$/)
  await expect(page.getByText('No events match this search and filters.')).toBeVisible()
})

test('shows a habit’s week and its streak', async ({ page }) => {
  await openEvents(page)
  const mobility = entry(page, EVENTS_TABLE_TITLES.mobility)
  await expect(mobility.getByText('1 of 3')).toBeVisible()
  await pressSeriesEvents(page, EVENTS_TABLE_TITLES.mobility, true)
  await expect(mobility.getByText('2-week streak')).toBeVisible()
  await pressSeriesEvents(page, EVENTS_TABLE_TITLES.reading, true)
  const reading = entry(page, EVENTS_TABLE_TITLES.reading)
  await expect(reading.getByText('No streak yet')).toBeVisible()
})

test('the track switch saves for a series and a one-off, and survives a reload', async ({
  page,
  eventsUser,
}) => {
  await openEvents(page)
  const reading = page.getByRole('switch', { name: `Track ${EVENTS_TABLE_TITLES.reading}` })
  const oneOff = page.getByRole('switch', { name: `Track ${eventsTableOneOffTitle(1)}` })
  await expect(reading).toHaveAttribute('aria-checked', 'true')
  await expect(oneOff).toHaveAttribute('aria-checked', 'false')

  // A click before hydration does nothing; the stored flag is the proof.
  const flags = (): ReturnType<typeof trackedFlags> =>
    trackedFlags(eventsUser.seriesIds.reading, eventsUser.firstOneOffId)
  await expect(async () => {
    await reading.click()
    await expect
      .poll(async () => (await flags()).series, {
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
      .toBe(false)
  }).toPass()
  await oneOff.click()
  await expect.poll(async () => (await flags()).event).toBe(true)

  await page.reload()
  await expect(reading).toHaveAttribute('aria-checked', 'false')
  await expect(oneOff).toHaveAttribute('aria-checked', 'true')
  await expect(entry(page, eventsTableOneOffTitle(1)).getByText('Not done')).toBeVisible()
})

test('/habits redirects here and ?edit= opens that series’ edit dialog', async ({
  page,
  eventsUser,
}) => {
  await page.goto(`/habits?edit=${eventsUser.seriesIds.standup}`)
  await expect(page).toHaveURL(new RegExp(`/events\\?edit=${eventsUser.seriesIds.standup}$`))
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(
    EVENTS_TABLE_TITLES.standup,
  )
})

test('closing the ?edit= dialog drops the param, and following the link again reopens it (#617)', async ({
  page,
  eventsUser,
}) => {
  const editUrl = new RegExp(`/events\\?edit=${eventsUser.seriesIds.mobility}$`)
  // Wait on the dialog, not the heading: an open modal hides the h1.
  await page.goto(`/events?edit=${eventsUser.seriesIds.mobility}`)
  const dialog = page.getByRole('dialog', { name: 'Edit series' })
  await expect(dialog).toBeVisible()

  // Escape is a no-op until hydration; retry until the dialog really closes.
  await expect(async () => {
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await expect(page).not.toHaveURL(/[?&]edit=/)

  // The way a user follows it again: global search's Recurring group, which
  // lists tracked series only (mobility is tracked; standup is not).
  const search = page.getByRole('combobox', { name: 'Global search' })
  await search.fill(EVENTS_TABLE_TITLES.mobility)
  // The same title also shows its nearest session under Events (it goes to the
  // calendar), so pick the one in the Recurring group.
  await page
    .getByRole('group', { name: 'Recurring' })
    .getByRole('option', { name: EVENTS_TABLE_TITLES.mobility })
    .click()
  await expect(page).toHaveURL(editUrl)
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(
    EVENTS_TABLE_TITLES.mobility,
  )
})

test('an ?edit= id that is not one of the viewer’s series is ignored', async ({ page }) => {
  await openEvents(page, '/events?edit=00000000-0000-4000-8000-000000000000')
  await expect(entries(page, 'Upcoming')).toHaveCount(FIRST_UPCOMING_ROWS)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

for (const width of PHONE_WIDTHS) {
  test.describe(`on a ${width}px phone`, () => {
    test.use({ viewport: { width, height: PHONE_HEIGHT } })

    test('shows each filter’s value in full', async ({ page }) => {
      await openEvents(page)
      expect(await clippedFilters(page)).toEqual([])
      // The longest value of each filter.
      await openEvents(page, '/events?type=repeating&tracking=untracked&sort=name')
      expect(await clippedFilters(page)).toEqual([])
    })

    test('keeps every switch, action and toggle in view at 44px, no sideways scroll', async ({
      page,
    }) => {
      await openEvents(page, '/events?past=1')
      await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
      expect(await fitsWidth(page)).toEqual([true, true])

      for (const group of ['Upcoming', 'Recurring', 'Past'] as const) {
        await expectTapTargetInView(page, toggle(page, group))
      }
      const habit = entry(page, EVENTS_TABLE_TITLES.mobility)
      await expect(habit.getByText('1 of 3')).toBeVisible()
      const habitSwitch = habit.getByRole('switch', {
        name: `Track ${EVENTS_TABLE_TITLES.mobility}`,
      })
      await expectTapTargetInView(page, habitSwitch.locator('xpath=ancestor::label'))
      for (const name of ['Edit series', 'Delete series']) {
        await expectTapTargetInView(
          page,
          habit.getByRole('button', { name: `${name}: ${EVENTS_TABLE_TITLES.mobility}` }),
        )
      }
      const oneOff = entry(page, eventsTableOneOffTitle(1))
      for (const name of ['Edit event', 'Delete event']) {
        await expectTapTargetInView(
          page,
          oneOff.getByRole('button', { name: `${name}: ${eventsTableOneOffTitle(1)}` }),
        )
      }
      await pressSeriesEvents(page, EVENTS_TABLE_TITLES.mobility, true)
      await expect(habit.getByText('2-week streak')).toBeVisible()
      expect(await fitsWidth(page)).toEqual([true, true])
    })
  })
}

/** Where the parts of an entry's lines are: horizontal edges, and each text's vertical middle. */
async function lineGeometry(row: Locator): Promise<{
  readonly row: number
  readonly chevron: number | null
  readonly dot: number
  readonly name: number
  readonly words: number | null
  readonly week: number | null
}> {
  return row.evaluate((item) => {
    const box = (selector: string): DOMRect | null =>
      item.querySelector(selector)?.getBoundingClientRect() ?? null
    const middle = (selector: string): number | null => {
      const found = box(selector)
      return found === null ? null : found.top + found.height / 2
    }
    return {
      row: item.getBoundingClientRect().left,
      chevron: box('[data-part="expander"] svg')?.left ?? null,
      dot: box('[data-part="title"] > span')!.left,
      name: box('h3')!.left,
      words: middle('[data-part="meta"]'),
      week: middle('[data-part="tracking"] > span'),
    }
  })
}

for (const viewport of [PHONE, LAPTOP]) {
  test.describe(`the slim line at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('keeps the week’s count level with the rest of its line', async ({ page }) => {
      await openEvents(page)
      const row = await lineGeometry(entry(page, EVENTS_TABLE_TITLES.mobility))
      expect(Math.abs(row.week! - row.words!)).toBeLessThanOrEqual(1)
    })

    test('starts each line at the left edge below xl, and lines the dots up from xl', async ({
      page,
    }) => {
      await openEvents(page)
      const series = await lineGeometry(entry(page, EVENTS_TABLE_TITLES.mobility))
      const oneOff = await lineGeometry(entry(page, eventsTableOneOffTitle(1)))
      if (viewport === LAPTOP) {
        expect(oneOff.dot).toBeCloseTo(series.dot, 0)
        return
      }
      expect(series.chevron! - series.row).toBeCloseTo(0, 0)
      expect(series.dot - series.row).toBeLessThanOrEqual(MAX_DOT_INSET_PX)
      expect(oneOff.dot - oneOff.row).toBeCloseTo(0, 0)
      await expectTapTargetInView(page, seriesEventsToggle(page, EVENTS_TABLE_TITLES.mobility))
    })
  })
}

test('fits ten one-line entries in view at 1512x749', async ({ page, eventsUser }) => {
  await addSeries(eventsUser.id, EXTRA_SERIES)
  await page.setViewportSize(LAPTOP)
  await openEvents(page)
  await expect(entries(page, 'Recurring')).toHaveCount(RECURRING_TITLES.length + EXTRA_SERIES)
  const boxes = await page.locator('[data-group-rows] > li').evaluateAll((items) =>
    items.map((item) => {
      const box = item.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom, height: box.height }
    }),
  )
  const inView = boxes.filter((box) => box.top >= 0 && box.bottom <= LAPTOP.height)
  expect(inView.length).toBeGreaterThanOrEqual(MIN_ROWS_IN_VIEW)
  expect(Math.max(...boxes.map((box) => box.height))).toBeLessThanOrEqual(MAX_ENTRY_PX)
})

// The slim line: days, first time, length, "+N more" and the zone note are never cut; only
// the variants and end date after them may end in "…". The rows below are the longest
// patterns `series-pattern-words.ts` can word. Times are 12-hour, the default.
const ROW_WIDTHS = [1280, 1366, 1512, 390, 320] as const
/** From here an entry is one line of columns. */
const WIDE_PX = 1280
const MAX_ORDINARY_ROW_PX = 46
const FAR_ZONE = 'America/Argentina/ComodRivadavia'
const FAR_ZONE_NOTE = 'ComodRivadavia time'
const ELEVEN_AM = 11 * 60
const NOON = 12 * 60
const NINE_AM = 9 * 60
const LAST_WEDNESDAY = { freq: 'monthly', nthOrdinal: -1, nthWeekday: 3 } as const
const SIX_DAYS = [1, 2, 3, 4, 5, 6]
/** The most times a day a series takes beside its own, half an hour apart. */
const MANY_SLOTS = Array.from({ length: 12 }, (_, index) => ({
  slot: index + 1,
  startMinutes: ELEVEN_AM + (index + 1) * 30,
  durationMin: 30,
}))
const VARIANTS = [2, 4].map((weekday) => ({ weekday, title: 'Other' }))
const NEXT_YEAR_END = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 11, 30, 12))
const LAST_YEAR_END = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 11, 30, 12))

interface PatternRow extends RowPattern {
  /** What the line must show whole, in the order it says them. */
  readonly parts: readonly string[]
  /** A short pattern, whose entry stays one line high from `xl`. */
  readonly ordinary?: boolean
}

const PATTERN_ROWS: readonly PatternRow[] = [
  {
    title: 'Fit ordinary',
    rule: { freq: 'weekly', weekdays: [1, 3, 5] },
    startMinutes: NINE_AM,
    durationMin: 30,
    parts: ['Mon, Wed, Fri', '9:00 AM', '30m'],
    ordinary: true,
  },
  {
    title: 'Fit weekdays',
    rule: { freq: 'weekly', weekdays: [1, 2, 3, 4, 5] },
    startMinutes: ELEVEN_AM,
    durationMin: 30,
    parts: ['Every weekday', '11:00 AM', '30m'],
    ordinary: true,
  },
  {
    title: 'Fit monthly',
    rule: LAST_WEDNESDAY,
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    parts: ['Monthly on the last Wednesday', '11:00 AM', '1440m'],
  },
  {
    title: 'Fit yearly',
    rule: { freq: 'yearly', month: 9, dayOfMonth: 30 },
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    parts: ['Yearly on September 30', '11:00 AM', '1440m'],
  },
  {
    title: 'Fit four days',
    rule: { freq: 'weekly', weekdays: [1, 2, 3, 4] },
    startMinutes: ELEVEN_AM,
    durationMin: 600,
    parts: ['Mon, Tue, Wed, Thu', '11:00 AM', '600m'],
  },
  {
    title: 'Fit six days',
    rule: { freq: 'weekly', weekdays: SIX_DAYS },
    startMinutes: NOON,
    durationMin: 1440,
    parts: ['Mon, Tue, Wed, Thu, Fri, Sat', '12:00 PM', '1440m'],
  },
  {
    title: 'Fit many times',
    rule: { freq: 'daily', slots: MANY_SLOTS },
    startMinutes: ELEVEN_AM,
    durationMin: 30,
    parts: ['Every day', '11:00 AM', '30m', '+12 more'],
  },
  // An earlier time on two days: the first time's length then names the other five.
  {
    title: 'Fit day suffix',
    rule: {
      freq: 'daily',
      slots: [{ slot: 1, startMinutes: 600, durationMin: 45, weekdays: [0, 1, 3, 5, 6] }],
    },
    startMinutes: ELEVEN_AM,
    durationMin: 30,
    parts: ['Every day', '10:00 AM', '45m (Sun/Mon/Wed/Fri/Sat)', '+1 more'],
  },
  {
    title: 'Fit far zone',
    rule: { freq: 'weekly', weekdays: [3] },
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    timeZone: FAR_ZONE,
    parts: ['Every Wednesday', '11:00 AM', '1440m', FAR_ZONE_NOTE],
  },
  {
    title: 'Fit variants and end',
    rule: { freq: 'weekly', weekdays: [2, 4] },
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    dayVariants: VARIANTS,
    until: NEXT_YEAR_END,
    parts: ['Tue, Thu', '11:00 AM', '1440m'],
  },
  {
    title: 'Fit all weekly',
    rule: { freq: 'weekly', weekdays: SIX_DAYS, slots: MANY_SLOTS },
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    timeZone: FAR_ZONE,
    dayVariants: VARIANTS,
    until: NEXT_YEAR_END,
    parts: ['Mon, Tue, Wed, Thu, Fri, Sat', '11:00 AM', '1440m', '+12 more', FAR_ZONE_NOTE],
  },
  {
    title: 'Fit all monthly',
    rule: LAST_WEDNESDAY,
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    timeZone: FAR_ZONE,
    until: NEXT_YEAR_END,
    parts: ['Monthly on the last Wednesday', '11:00 AM', '1440m', FAR_ZONE_NOTE],
  },
  {
    title: 'Fit ended',
    rule: LAST_WEDNESDAY,
    startMinutes: ELEVEN_AM,
    durationMin: 1440,
    timeZone: FAR_ZONE,
    until: LAST_YEAR_END,
    parts: ['Monthly on the last Wednesday', '11:00 AM', '1440m', FAR_ZONE_NOTE],
  },
]

/**
 * What is wrong with one entry's line: a part that is cut, outside the entry or over another
 * part, a press that another entry takes, or a line starting with "·". Read from the text's own boxes, whatever elements hold it.
 */
async function lineFaults(row: Locator, parts: readonly string[]): Promise<readonly string[]> {
  return row.evaluate((item, wanted) => {
    const faults: string[] = []
    const line = item.querySelector('[data-part="meta"] > div')!
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    const chars: { node: Text; offset: number }[] = []
    let text = ''
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      if (node.parentElement!.closest('.sr-only')) continue
      for (let offset = 0; offset < node.length; offset += 1) chars.push({ node, offset })
      text += node.data.replaceAll('\u00a0', ' ')
    }
    const rectsOf = (from: number, to: number): DOMRect[] => {
      const range = document.createRange()
      range.setStart(chars[from]!.node, chars[from]!.offset)
      range.setEnd(chars[to]!.node, chars[to]!.offset + 1)
      return [...range.getClientRects()].filter((rect) => rect.width > 0)
    }
    const outer = item.getBoundingClientRect()
    const boxes: { owner: string; rect: DOMRect }[] = []
    let from = 0
    for (const part of wanted) {
      const start = text.indexOf(part, from)
      if (start < 0) {
        faults.push(`"${part}" is not on the line: "${text}"`)
        continue
      }
      from = start + part.length
      const rects = rectsOf(start, from - 1)
      for (
        let held = chars[start]!.node.parentElement!;
        held !== item;
        held = held.parentElement!
      ) {
        const style = getComputedStyle(held)
        if (style.overflowX === 'visible') continue
        const box = held.getBoundingClientRect()
        if (rects.some((rect) => rect.bottom > box.bottom + rect.height / 2)) {
          faults.push(`"${part}" is cut below`)
        }
        // An ellipsis takes about one letter's height from the end of a cut box.
        const dots =
          style.textOverflow === 'ellipsis' && held.scrollWidth > held.clientWidth
            ? parseFloat(style.fontSize)
            : 0
        const over = Math.max(
          ...rects.map((rect) => Math.max(rect.right - (box.right - dots), box.left - rect.left)),
        )
        if (over > 0.5) {
          faults.push(`"${part}" is cut by ${Math.ceil(over)}px in ${Math.round(box.width)}px`)
        }
      }
      for (const rect of rects) {
        if (rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5) {
          faults.push(`"${part}" runs outside the entry`)
        }
        boxes.push({ owner: part, rect })
      }
    }
    const others = '[data-part="title"] h3, [data-part="meta"] > p, [data-part="tracking"] > span'
    const controls = '[data-part="switch"] label, [data-part="actions"] button'
    for (const element of item.querySelectorAll(`${others}, ${controls}`)) {
      boxes.push({
        owner: element.textContent || element.tagName,
        rect: element.getBoundingClientRect(),
      })
    }
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        const across = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const down = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
        if (a.owner !== b.owner && across > 0.5 && down > 0.5 && wanted.includes(a.owner)) {
          faults.push(`"${a.owner}" lies over "${b.owner}"`)
        }
      }
    }
    // A press on any letter belongs to this entry, not to the one above or below.
    item.scrollIntoView({ block: 'center', behavior: 'instant' })
    const taken = new Set<string>()
    for (const [index, letter] of [...text].entries()) {
      const rect = letter === ' ' ? undefined : rectsOf(index, index)[0]
      if (rect === undefined) continue
      for (const y of [rect.top + 1, rect.bottom - 1]) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, y)
        const owner = hit?.closest('[data-group-rows] > li')
        if (owner && owner !== item) taken.add(owner.querySelector('h3')!.textContent)
      }
    }
    for (const owner of taken) faults.push(`a press on the line lands in "${owner}"`)
    const glyphs = [...text]
      .map((letter, index) => ({
        letter,
        rect: letter === ' ' ? undefined : rectsOf(index, index)[0],
      }))
      .filter((glyph) => glyph.rect !== undefined)
    for (const { letter, rect } of glyphs) {
      if (letter !== '·') continue
      const middle = rect!.top + rect!.height / 2
      const led = glyphs.some(
        (glyph) =>
          glyph.letter !== '·' &&
          glyph.rect!.left < rect!.left &&
          glyph.rect!.top < middle &&
          glyph.rect!.bottom > middle,
      )
      if (!led) faults.push('a line starts with "·"')
    }
    return faults
  }, parts)
}

for (const width of ROW_WIDTHS) {
  test(`never cuts days, time or length in a slim entry at ${width}px`, async ({
    page,
    eventsUser,
  }) => {
    await seedRowPatterns(eventsUser.id, PATTERN_ROWS)
    await page.setViewportSize({ width, height: LAPTOP.height })
    await openEvents(page, '/events?past=1')
    await expect(entry(page, 'Fit ended')).toBeVisible()
    const faults: string[] = []
    for (const { title, parts, ordinary } of PATTERN_ROWS) {
      const row = entry(page, title)
      faults.push(...(await lineFaults(row, parts)).map((fault) => `${title}: ${fault}`))
      const height = (await row.boundingBox())!.height
      if (ordinary && width >= WIDE_PX && height > MAX_ORDINARY_ROW_PX) {
        faults.push(`${title}: ${height}px high`)
      }
    }
    expect(faults).toEqual([])
    expect(await fitsWidth(page)).toEqual([true, true])
  })
}

test('gives a series with nothing next the next date’s column too', async ({
  page,
  eventsUser,
}) => {
  await seedRowPatterns(eventsUser.id, PATTERN_ROWS)
  await openEvents(page, '/events?past=1')
  const spare = await entry(page, 'Fit ended').evaluate((item) => {
    const meta = item.querySelector('[data-part="meta"]')!
    return meta.clientWidth - meta.firstElementChild!.getBoundingClientRect().width
  })
  expect(spare).toBeLessThanOrEqual(1)
})

test('keeps every control at 44px on a 390px phone, no sideways scroll', async ({
  page,
  eventsUser,
}) => {
  await addSeries(eventsUser.id, EXTRA_SERIES)
  await page.setViewportSize(DENSE_PHONE)
  await openEvents(page, '/events?past=1')
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
  expect(await fitsWidth(page)).toEqual([true, true])
  const small = await page.locator('main').evaluate((main, min) => {
    const controls = [...main.querySelectorAll('button, input, a[href]')]
    return controls.flatMap((control) => {
      // A switch is pressed through its label.
      const target = control.getAttribute('role') === 'switch' ? control.closest('label')! : control
      const box = target.getBoundingClientRect()
      if (box.width <= 1 || control.closest('[aria-hidden="true"]')) return []
      // The days' words take presses on a taller ::after.
      const after = parseFloat(getComputedStyle(target, '::after').height) || 0
      const height = Math.max(box.height, after)
      if (box.width >= min && height >= min) return []
      return [`${target.getAttribute('aria-label') ?? target.textContent}: ${box.width}x${height}`]
    })
  }, MIN_TAP_PX - LAYOUT_ROUNDING_PX)
  expect(small).toEqual([])
})

for (const width of [320, 375, 390] as const) {
  test.describe(`one-off dates on a ${width}px phone`, () => {
    test.use({ viewport: { width, height: PHONE_HEIGHT } })

    test('read in full beside "Not done"', async ({ page, eventsUser }) => {
      await executeRaw(
        `update events set tracked = true where user_id = '${eventsUser.id}' and series_id is null`,
      )
      await openEvents(page)
      await expect(entries(page, 'Upcoming').first().getByText('Not done')).toBeVisible()
      const cut = await entries(page, 'Upcoming')
        .locator('[data-part="meta"] p:last-child')
        .evaluateAll((dates) =>
          dates
            .filter((date) => date.scrollWidth > date.clientWidth)
            .map((date) => date.textContent),
        )
      expect(cut).toEqual([])
    })
  })
}

test.describe('on a 375px phone', () => {
  test.use({ viewport: PHONE })

  test('the entry switch saves and survives a reload', async ({ page, eventsUser }) => {
    await openEvents(page)
    const oneOff = page.getByRole('switch', { name: `Track ${eventsTableOneOffTitle(1)}` })
    await expect(oneOff).toHaveAttribute('aria-checked', 'false')
    await expect(async () => {
      await oneOff.click()
      await expect
        .poll(
          async () =>
            (await trackedFlags(eventsUser.seriesIds.reading, eventsUser.firstOneOffId)).event,
          { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS },
        )
        .toBe(true)
    }).toPass()
    await page.reload()
    await expect(oneOff).toHaveAttribute('aria-checked', 'true')
    await expect(entry(page, eventsTableOneOffTitle(1)).getByText('Not done')).toBeVisible()
  })

  test('filters from the wrapped toolbar', async ({ page }) => {
    await openEvents(page)
    await choose(page, 'Type', 'Recurring', /[?&]type=repeating$/)
    await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
    await expect(toggle(page, 'Upcoming')).toHaveCount(0)
    expect(await fitsWidth(page)).toEqual([true, true])
  })
})

test.describe('at a 1512px laptop width', () => {
  test.use({ viewport: LAPTOP, deviceScaleFactor: 2 })

  test('a long one-off title wraps in full, centred in its entry', async ({ page, eventsUser }) => {
    await addUpcomingOneOffs(eventsUser.id, [LONG_EMOJI_TITLE, LONG_TITLE])
    await openEvents(page)
    // The emoji-led title leads Upcoming, right under the group heading.
    await expect(titlesOf(page, 'Upcoming').first()).toHaveText(LONG_EMOJI_TITLE)
    for (const title of [LONG_EMOJI_TITLE, LONG_TITLE]) {
      const fit = await titleFit(page, title)
      // No expander holds a one-off's title, so the line shows all of it.
      expect(fit.height, title).toBeGreaterThan(MAX_LINE_PX)
      expect(fit.cut, title).toBe(false)
      await expect(entry(page, title).getByRole('heading', { level: 3 })).toHaveAttribute(
        'title',
        title,
      )
      expect(
        Math.abs(fit.above - fit.below),
        `${title}: ${fit.above}px above, ${fit.below}px below`,
      ).toBeLessThanOrEqual(CENTRED_TOLERANCE_PX)
    }
  })
})

// Between sm and lg the expanded sidebar leaves too little width for one row, so entries stack;
// from lg they sit on one row. The title keeps a usable width either side of that step.
for (const viewport of [TABLET, SMALL_LAPTOP]) {
  test.describe(`at ${viewport.width}px with the sidebar expanded`, () => {
    test.use({ viewport })

    test('the entry title has a usable width', async ({ page }) => {
      await openEvents(page)
      await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()
      // The title block, not the h3: a short title's h3 is only as wide as its text.
      const title = await entry(page, eventsTableOneOffTitle(1))
        .locator('[data-part="title"]')
        .boundingBox()
      expect(title).not.toBeNull()
      expect(title!.width).toBeGreaterThan(MIN_TITLE_PX)
      expect(await fitsWidth(page)).toEqual([true, true])
    })

    test('a completed badge does not squeeze the title', async ({ page }) => {
      await openEvents(page, '/events?past=1')
      const completed = entry(page, EVENTS_TABLE_PAST_TITLES.swap)
      await expect(completed.getByText('completed', { exact: true })).toBeVisible()
      // The badge takes its room from the empty part of the column, not from the words.
      expect((await titleFit(page, EVENTS_TABLE_PAST_TITLES.swap)).cut).toBe(false)
      expect(await fitsWidth(page)).toEqual([true, true])
    })
  })
}

for (const viewport of [PHONE, DESKTOP]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    if (viewport === DESKTOP) {
      test('lays each entry out on one row with no sideways overflow', async ({ page }) => {
        await openEvents(page)
        const first = entry(page, eventsTableOneOffTitle(1))
        const title = await first.getByRole('heading', { level: 3 }).boundingBox()
        const toggleBox = await first.getByRole('switch').boundingBox()
        expect(title).not.toBeNull()
        expect(toggleBox).not.toBeNull()
        // From lg the title and the switch share the row's line.
        expect(
          Math.abs(title!.y + title!.height / 2 - (toggleBox!.y + toggleBox!.height / 2)),
        ).toBeLessThan(MIN_TAP_PX / 2)
        expect(await fitsWidth(page)).toEqual([true, true])
      })
    }

    for (const theme of THEMES) {
      test(`has no WCAG AA axe violations in the ${theme} theme`, async ({ page }) => {
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        // Past open, so every group's entries are on the page.
        await openEvents(page, '/events?past=1')
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}

// cybond-specs#57: a series' entry opens to list its own events, the next few
// upcoming and the last few past, each linking to its session page. Which series
// is open, and how far each direction is shown, live in the URL. The seeded
// mobility series has one upcoming session and seven completed past ones.
const MOBILITY_PAST = 7
const SESSION_HREF = /^\/sessions\/[0-9a-f-]{36}$/

/** The "Events" toggle on the series entry `title`. */
function seriesEventsToggle(page: Page, title: string): Locator {
  return page.getByRole('button', { name: `Events, ${title}`, exact: true })
}

/** One direction's list in the open series' events. */
function seriesEvents(page: Page, direction: 'Upcoming' | 'Past'): Locator {
  return page.getByRole('list', { name: direction, exact: true }).locator(':scope > li')
}

/** Presses a series' Events toggle until it reads `expanded`: a press before hydration does nothing. */
async function pressSeriesEvents(page: Page, title: string, expanded: boolean): Promise<void> {
  await expect(async () => {
    await seriesEventsToggle(page, title).click()
    await expect(seriesEventsToggle(page, title)).toHaveAttribute(
      'aria-expanded',
      String(expanded),
      { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS },
    )
  }).toPass()
}

test('a series opens to its own events, shows more past ones, and closes', async ({
  page,
  eventsUser,
}) => {
  const mobility = EVENTS_TABLE_TITLES.mobility
  const seriesId = eventsUser.seriesIds.mobility
  await openEvents(page)
  await expect(seriesEventsToggle(page, mobility)).toHaveAttribute('aria-expanded', 'false')
  await expect(seriesEvents(page, 'Past')).toHaveCount(0)

  await pressSeriesEvents(page, mobility, true)
  await expect(page).toHaveURL(new RegExp(`/events\\?open=${seriesId}$`))
  const regionId = await seriesEventsToggle(page, mobility).getAttribute('aria-controls')
  await expect(page.locator(`[id="${regionId}"]`)).toBeVisible()
  await expect(seriesEvents(page, 'Upcoming')).toHaveCount(1)
  await expect(seriesEvents(page, 'Past')).toHaveCount(SERIES_EVENTS_FIRST)
  const latest = seriesEvents(page, 'Past').first()
  await expect(latest).toContainText('Done')
  await expect(latest).toContainText('No check-in')
  await expect(latest.getByRole('link')).toHaveAttribute('href', SESSION_HREF)

  const more = MOBILITY_PAST - SERIES_EVENTS_FIRST
  await page.getByRole('link', { name: `Show ${more} more past events`, exact: true }).click()
  await expect(page).toHaveURL(
    new RegExp(`/events\\?open=${seriesId}&openPast=${SERIES_EVENTS_FIRST + SERIES_EVENTS_STEP}$`),
  )
  await expect(seriesEvents(page, 'Past')).toHaveCount(MOBILITY_PAST)
  await expect(page.getByRole('link', { name: /^Show \d+ more past events$/ })).toHaveCount(0)

  // Another series' entry still opens on its own.
  await expect(seriesEventsToggle(page, EVENTS_TABLE_TITLES.reading)).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await pressSeriesEvents(page, mobility, false)
  await expect(page).toHaveURL(/\/events$/)
  await expect(seriesEvents(page, 'Past')).toHaveCount(0)
})

test('an ?open= series that is not the viewer’s shows nothing', async ({ page }) => {
  const other = await seedEventsTableUser()
  try {
    await openEvents(page, `/events?open=${other.seriesIds.mobility}`)
    await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
    for (const title of RECURRING_TITLES) {
      await expect(seriesEventsToggle(page, title)).toHaveAttribute('aria-expanded', 'false')
    }
    await expect(seriesEvents(page, 'Upcoming')).toHaveCount(0)
    await expect(seriesEvents(page, 'Past')).toHaveCount(0)
  } finally {
    await deleteUser(other.id)
  }
})

for (const viewport of [PHONE, DESKTOP]) {
  test.describe(`with a series' events open at ${viewport.width}px`, () => {
    test.use({ viewport })

    if (viewport === PHONE) {
      test('keeps the toggle and every event link in view at 44px', async ({
        page,
        eventsUser,
      }) => {
        await openEvents(page, `/events?open=${eventsUser.seriesIds.mobility}`)
        await expect(seriesEvents(page, 'Past')).toHaveCount(SERIES_EVENTS_FIRST)
        expect(await fitsWidth(page)).toEqual([true, true])
        await expectTapTargetInView(page, seriesEventsToggle(page, EVENTS_TABLE_TITLES.mobility))
        for (const link of await seriesEvents(page, 'Past').getByRole('link').all()) {
          await expect(link).toHaveAttribute('href', SESSION_HREF)
          const box = await link.boundingBox()
          expect(box).not.toBeNull()
          expect(box!.height).toBeGreaterThanOrEqual(MIN_TAP_PX - LAYOUT_ROUNDING_PX)
        }
      })
    }

    for (const theme of THEMES) {
      test(`has no WCAG AA axe violations in the ${theme} theme`, async ({ page, eventsUser }) => {
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openEvents(page, `/events?open=${eventsUser.seriesIds.mobility}`)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(seriesEvents(page, 'Past')).toHaveCount(SERIES_EVENTS_FIRST)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}

// cybond-specs#57 slice 2: two or more series merge into one, each source's
// weekday becoming that day of the merged series, after a preview that names
// it and counts what moves. The merged series offers Undo in its toast and on
// its row until it is changed. Sources that share a weekday become two times of
// that day (cybond-specs#58), refused only when they start together. What to know
// first of a series from Google Calendar is told and blocks nothing (cybond-specs#90).
const MERGED_NAME = 'Swim'

/** Opens the merge dialog, retried until hydration makes its button live. */
async function openMerge(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Merge series' })
  await expect(async () => {
    await page.getByRole('button', { name: 'Merge series', exact: true }).click()
    await expect(dialog).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  return dialog
}

/** Picks `titles` in the open merge dialog and previews the merge. */
async function previewMerge(dialog: Locator, titles: readonly string[]): Promise<void> {
  for (const title of titles) await dialog.getByRole('checkbox', { name: title }).check()
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeVisible()
}

/** Merges the seeded swim pair into "Swim" through the dialog. */
async function mergeSwims(page: Page): Promise<void> {
  const dialog = await openMerge(page)
  await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click()
  await expect(dialog).toBeHidden()
}

test('opens the merge preview at its top after the picks were scrolled, on a phone', async ({
  page,
  eventsUser,
}) => {
  await seedMergePair(eventsUser.id)
  await page.setViewportSize(SHORT_PHONE)
  await openEvents(page)
  const dialog = await openMerge(page)
  for (const title of [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills]) {
    await dialog.getByRole('checkbox', { name: title }).check()
  }
  const scrolled = await dialog.evaluate((node) => {
    node.scrollTop = node.scrollHeight
    return node.scrollTop
  })
  expect(scrolled).toBeGreaterThan(0)

  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(dialog.getByRole('list', { name: 'The merged week' })).toBeAttached()
  await expect(dialog.getByRole('heading', { name: 'Merge series' })).toBeInViewport({ ratio: 1 })
})

test('merges two series after a preview, rolls their past up, and undoes from the row', async ({
  page,
  eventsUser,
}) => {
  await seedMergePair(eventsUser.id)
  await openEvents(page)
  const dialog = await openMerge(page)
  await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue(MERGED_NAME)
  const week = dialog.getByRole('list', { name: 'The merged week' }).getByRole('listitem')
  await expect(week).toHaveCount(2)
  await expect(week.nth(0)).toContainText(`Tuesday: ${MERGE_PAIR_TITLES.laps}`)
  await expect(week.nth(1)).toContainText(`Thursday: ${MERGE_PAIR_TITLES.drills}`)
  await expect(dialog).toContainText('2 upcoming events move to the merged series.')
  await expect(dialog).toContainText('1 fixed event moves with them. Merging confirms its move.')
  await expect(dialog).toContainText(
    'Tracking, fixed and gear are each on for the whole merged series',
  )
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText(`Merged into “${MERGED_NAME}”`)).toBeVisible()

  // The sources leave the list; the merged series holds the past session laps kept.
  await expect(titlesOf(page, 'Recurring')).toHaveText([...RECURRING_TITLES, MERGED_NAME])
  await pressSeriesEvents(page, MERGED_NAME, true)
  await expect(seriesEvents(page, 'Past')).toHaveCount(1)

  await page.reload()
  await waitForHydration(page, 'h2 > button[aria-expanded]')
  const undoRow = page.getByRole('button', { name: `Undo merge, ${MERGED_NAME}`, exact: true })
  // The row's Undo asks first; Keep merged changes nothing.
  await undoRow.click()
  const confirm = page.getByRole('alertdialog', { name: `Undo merge of “${MERGED_NAME}”?` })
  await confirm.getByRole('button', { name: 'Keep merged' }).click()
  await expect(confirm).toBeHidden()
  await expect(undoRow).toBeFocused()
  await undoRow.click()
  await confirm.getByRole('button', { name: 'Undo merge', exact: true }).click()
  await expect(page.getByText('Merge undone')).toBeVisible()
  await expect(titlesOf(page, 'Recurring')).toHaveText([
    ...RECURRING_TITLES,
    MERGE_PAIR_TITLES.laps,
    MERGE_PAIR_TITLES.drills,
  ])
  await expect(page.getByRole('button', { name: /^Undo merge, / })).toHaveCount(0)
})

test('the merge toast’s Undo restores the sources', async ({ page, eventsUser }) => {
  await seedMergePair(eventsUser.id)
  await openEvents(page)
  await mergeSwims(page)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText('Merge undone')).toBeVisible()
  await expect(titlesOf(page, 'Recurring')).toHaveText([
    ...RECURRING_TITLES,
    MERGE_PAIR_TITLES.laps,
    MERGE_PAIR_TITLES.drills,
  ])
})

// With one series left "Merge series" goes away: focus moves to the merged row, not the page.
test('merging the last two running series moves focus to the merged row', async ({
  page,
  eventsUser,
}) => {
  await executeRaw(
    `delete from events where user_id = '${eventsUser.id}' and series_id is not null`,
  )
  await executeRaw(`delete from event_series where user_id = '${eventsUser.id}'`)
  await seedMergePair(eventsUser.id)
  await openEvents(page)
  await mergeSwims(page)
  await expect(page.getByRole('button', { name: 'Merge series', exact: true })).toHaveCount(0)
  await expect(seriesEventsToggle(page, MERGED_NAME)).toBeFocused()
})

// With Merge series and the merged row both out of reach, focus still lands somewhere.
for (const { name, path, folded, lands } of [
  // Folded, the merged row is hidden: the Past group is the next place on the page.
  { name: 'with Recurring folded', path: '/events', folded: true, lands: '#events-past' },
  {
    name: 'with Past alone and nothing in it',
    path: '/events?type=past&q=Swim',
    folded: false,
    lands: '#events-heading',
  },
]) {
  test(`merging the last two series ${name} keeps focus on the page`, async ({
    page,
    eventsUser,
  }) => {
    await executeRaw(
      `delete from events where user_id = '${eventsUser.id}' and series_id is not null`,
    )
    await executeRaw(`delete from event_series where user_id = '${eventsUser.id}'`)
    await seedMergePair(eventsUser.id)
    if (folded) {
      await openEvents(page, path)
      await press(page, 'Recurring', false)
    } else {
      // Past alone has no group toggle for `openEvents` to wait on.
      await page.goto(path)
      await waitForHydration(page, '[data-merge-series]')
      await waitForFirstLoadSettled(page, COLD_ROUTE_TIMEOUT_MS)
    }
    await mergeSwims(page)
    await expect(page.getByRole('button', { name: 'Merge series', exact: true })).toHaveCount(0)
    await expect(page.locator(lands)).toBeFocused()
  })
}

test('an opened series lists its days when they differ', async ({ page, eventsUser }) => {
  await seedMergePair(eventsUser.id)
  await openEvents(page)
  await mergeSwims(page)
  await pressSeriesEvents(page, MERGED_NAME, true)
  await expect(page.getByRole('list', { name: 'Days' }).getByRole('listitem')).toHaveText([
    `Tuesday: ${MERGE_PAIR_TITLES.laps}, 7:00 AM · 30m`,
    `Thursday: ${MERGE_PAIR_TITLES.drills}, 7:30 AM · 45m`,
  ])
})

test('merges, by keyboard, series that share a weekday into two times of that day', async ({
  page,
}) => {
  await openEvents(page)
  const dialog = await openMerge(page)
  for (const title of [EVENTS_TABLE_TITLES.mobility, EVENTS_TABLE_TITLES.standup]) {
    await dialog.getByRole('checkbox', { name: title }).press('Space')
    await expect(dialog.getByRole('checkbox', { name: title })).toBeChecked()
  }
  await dialog.getByRole('button', { name: 'Preview', exact: true }).press('Enter')
  const mondays = dialog
    .getByRole('list', { name: 'The merged week' })
    .getByRole('listitem')
    .filter({ hasText: 'Monday' })
  await expect(mondays).toHaveCount(2)
  await expect(mondays.nth(0)).toContainText(`${EVENTS_TABLE_TITLES.mobility}, 7:00 AM`)
  await expect(mondays.nth(1)).toContainText(`${EVENTS_TABLE_TITLES.standup}, 9:30 AM`)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Name' }).fill(MERGED_NAME)
  // "press" does not wait for a disabled button, and Merge is until the preview settles.
  const merge = dialog.getByRole('button', { name: 'Merge', exact: true })
  await expect(merge).toBeEnabled()
  await merge.press('Enter')
  await expect(dialog).toBeHidden()
  // Sorted by the next start, and the merged series has made its coming weeks.
  await expect(titlesOf(page, 'Recurring')).toHaveText([MERGED_NAME, EVENTS_TABLE_TITLES.reading])
})

test('refuses to merge series that start together on a day, and says why', async ({
  page,
  eventsUser,
}) => {
  await seedMergePair(eventsUser.id, { sameStart: true })
  await openEvents(page)
  const dialog = await openMerge(page)
  await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
  await expect(dialog.getByRole('alert')).toContainText('both start at the same time on Tuesday.')
  await expect(dialog.getByRole('button', { name: 'Merge', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(titlesOf(page, 'Recurring')).toHaveText([
    ...RECURRING_TITLES,
    MERGE_PAIR_TITLES.drills,
    MERGE_PAIR_TITLES.laps,
  ])
})

test('tells what merging does to a series from Google Calendar, merges it, and undoes', async ({
  page,
  eventsUser,
}) => {
  await seedMergePair(eventsUser.id, { fromGoogle: true })
  await openEvents(page)
  const dialog = await openMerge(page)
  await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
  await expect(dialog.getByRole('list', { name: 'Good to know' }).getByRole('listitem')).toHaveText(
    [
      `“${MERGE_PAIR_TITLES.laps}” came from Google Calendar. Cybond is in charge of it from now on, so later changes in Google no longer reach it.`,
      'Marking it private in Google no longer makes it private here.',
      'Cy won’t see the merged series unless it looks at your calendar.',
    ],
  )
  const merge = dialog.getByRole('button', { name: 'Merge', exact: true })
  await expect(merge).toBeEnabled()
  await merge.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(titlesOf(page, 'Recurring')).toHaveText([...RECURRING_TITLES, MERGED_NAME])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText('Merge undone')).toBeVisible()
  await expect(titlesOf(page, 'Recurring')).toHaveText([
    ...RECURRING_TITLES,
    MERGE_PAIR_TITLES.laps,
    MERGE_PAIR_TITLES.drills,
  ])
})

test.describe('the merge dialog on a 375px phone', () => {
  test.use({ viewport: PHONE })

  test('keeps the button and every control at 44px, in view', async ({ page, eventsUser }) => {
    await seedMergePair(eventsUser.id, { fromGoogle: true })
    await openEvents(page)
    await expectTapTargetInView(page, page.getByRole('button', { name: 'Merge series' }))
    const dialog = await openMerge(page)
    for (const title of [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills]) {
      await expectTapTargetInView(page, dialog.locator('label', { hasText: title }))
    }
    await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    for (const name of ['Back', 'Merge']) {
      await expectTapTargetInView(page, dialog.getByRole('button', { name, exact: true }))
    }
    const back = await dialog.getByRole('button', { name: 'Back', exact: true }).boundingBox()
    const merge = await dialog.getByRole('button', { name: 'Merge', exact: true }).boundingBox()
    if (!back || !merge) throw new Error('The merge buttons have no box')
    const [upper, lower] = back.y < merge.y ? [back, merge] : [merge, back]
    expect(lower.y - (upper.y + upper.height)).toBeGreaterThanOrEqual(STACKED_BUTTON_GAP_PX)
  })
})

for (const theme of THEMES) {
  test(`a merged series row lists its times apart, fits a phone, ${theme}`, async ({
    page,
    eventsUser,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await seedMergePair(eventsUser.id)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await openEvents(page)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await mergeSwims(page)
    const words = page.getByRole('button', { name: new RegExp(`: ${MERGED_NAME}$`) }).filter({
      hasText: 'Tue',
    })
    const row = entry(page, MERGED_NAME)
    await expect(words).toBeVisible()
    await pressSeriesEvents(page, MERGED_NAME, true)
    const times = row.getByRole('listitem')
    await expect(times.filter({ hasText: /^7:00 AM · 30m$/ })).toHaveCount(1)
    await expect(times.filter({ hasText: /^2 variants$/ })).toHaveCount(1)
    expect((await fitsWidth(page)).every(Boolean)).toBe(true)
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

for (const theme of THEMES) {
  test(`the merge preview has no WCAG AA axe violations in the ${theme} theme`, async ({
    page,
    eventsUser,
  }) => {
    await seedMergePair(eventsUser.id, { sameStart: true, fromGoogle: true })
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await openEvents(page)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    const dialog = await openMerge(page)
    await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expect(dialog.getByRole('list', { name: 'Good to know' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// cybond-specs#87: whatever the list was set to, "Show it" on the notice of a
// new event ends with its row on screen.
const ADDED = 'Pottery'

/** `count` one-offs under way, so each is listed before one added now. */
async function addEarlier(userId: string, title: string, count: number): Promise<void> {
  const from = new Date(Date.now() - HOUR_MS).toISOString()
  const to = new Date(Date.now() + HOUR_MS / 2).toISOString()
  await executeRaw(
    `insert into events (user_id, title, start_at, end_at) select '${userId}', '${title}', '${from}', '${to}' from generate_series(1, ${count})`,
  )
}

async function startNewEvent(page: Page, title: string): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'New event' })
  // Retried: a press before hydration opens nothing.
  await expect(async () => {
    await page.getByRole('button', { name: 'New event', exact: true }).click()
    await expect(dialog).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await dialog.getByLabel('Title').fill(title)
  return dialog
}

async function save(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: /save/i }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('Event added', { exact: true })).toBeVisible()
}

/** Presses "Show it" and waits for the row of `title` that holds the focus. */
async function showIt(page: Page, title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Show it' }).click()
  await expect(page).toHaveURL(new RegExp(`[?&]q=${title}(&|$)`))
  const row = entry(page, title).filter({ has: page.locator(':focus') })
  await expect(row).toHaveCount(1)
  await expect(row).toBeInViewport()
  return row
}

test('Show it opens the rows behind "Show more" for one of many with its title', async ({
  page,
  eventsUser,
}) => {
  const earlier = 12
  await addEarlier(eventsUser.id, ADDED, earlier)
  await openEvents(page)
  await save(page, await startNewEvent(page, ADDED))

  await showIt(page, ADDED)

  await expect(entries(page, 'Upcoming')).toHaveCount(earlier + 1)
  await expect(entries(page, 'Upcoming').last().locator(':focus')).toHaveCount(1)
})

test('Show it finds the third of three with one title', async ({ page, eventsUser }) => {
  await addEarlier(eventsUser.id, ADDED, 2)
  await openEvents(page)
  await save(page, await startNewEvent(page, ADDED))

  await showIt(page, ADDED)

  await expect(entries(page, 'Upcoming')).toHaveCount(3)
  await expect(entries(page, 'Upcoming').last().locator(':focus')).toHaveCount(1)
})

test('Show it clears the Recurring filter for a one-time event', async ({ page }) => {
  await openEvents(page, '/events?type=repeating')
  await save(page, await startNewEvent(page, ADDED))

  await showIt(page, ADDED)

  await expect(page).not.toHaveURL(/type=/)
})

test('Show it opens a folded Upcoming for now, and it stays folded here', async ({ page }) => {
  await openEvents(page)
  await press(page, 'Upcoming', false)
  await save(page, await startNewEvent(page, ADDED))

  await showIt(page, ADDED)
  await expect(toggle(page, 'Upcoming')).toHaveAttribute('aria-expanded', 'true')

  await openEvents(page)
  await expect(toggle(page, 'Upcoming')).toHaveAttribute('aria-expanded', 'false')
})

test('Show it opens Past for a one-time event that has ended', async ({ page }) => {
  await openEvents(page)
  const dialog = await startNewEvent(page, ADDED)
  // The date's own button reads as the date. The 15th a month before it is over.
  await dialog.getByRole('button', { name: /^[A-Z][a-z]+ \d{1,2}, \d{4}$/ }).click()
  await page.getByRole('button', { name: 'Previous month' }).click()
  await page.getByRole('button', { name: /[A-Z][a-z]+ 15th/ }).click()
  await save(page, dialog)

  await showIt(page, ADDED)

  await expect(entries(page, 'Past')).toHaveCount(1)
})

test('copy days pressed, then Weekly, save one tracked series on those days', async ({
  page,
  eventsUser,
}) => {
  await openEvents(page)
  const dialog = await startNewEvent(page, ADDED)
  const copies = dialog.getByRole('group', { name: 'Copy to other days' })
  // The date's own day is pressed already, and cannot be pressed off. Late at
  // night the date offered is tomorrow's, so it is read off the form.
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  const own = names.indexOf((await copies.locator(':disabled').getAttribute('aria-label')) ?? '')
  for (const day of ['Monday', 'Wednesday', 'Friday']) {
    const button = copies.getByRole('button', { name: day })
    if (await button.isEnabled()) await button.click()
  }
  await dialog.getByRole('combobox', { name: 'Repeat' }).click()
  await page.getByRole('option', { name: 'Weekly' }).click()
  await save(page, dialog)

  const days = [...new Set([own, 1, 3, 5])].sort((a, b) => a - b)
  expect(await seriesDaysAndTracking(eventsUser.id, ADDED)).toEqual([
    { weekdays: days, tracked: true },
  ])
  await showIt(page, ADDED)
  await expect(entries(page, 'Recurring')).toHaveCount(1)
})

const NOTICE_VIEWPORTS = [
  { width: 1512, height: 749 },
  { width: 390, height: 844 },
] as const

for (const theme of ['dark', 'light'] as const) {
  for (const viewport of NOTICE_VIEWPORTS) {
    test(`the added notice has no axe violations at ${viewport.width} px in the ${theme} theme`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openEvents(page)
      await save(page, await startNewEvent(page, ADDED))
      // Held open while axe reads it: a hovered notice does not time out.
      await page.getByText('Event added', { exact: true }).hover()

      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass()
    })
  }
}
