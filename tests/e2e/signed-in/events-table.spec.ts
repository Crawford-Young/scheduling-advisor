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
  trackedFlags,
  type EventsTableUser,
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
// toggle naming its count, reached from jump chips, with search, Type,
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
const LONG_EMOJI_TITLE = '🚲 Pick up the replacement bicycle parts from the shop before it closes'
const LONG_TITLE = 'Return the borrowed camping stove and the folding chairs to the neighbours'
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
// Holds a filter's server render long enough for a chip press to land first.
const SLOW_NAVIGATION_MS = 2_000
// Short enough that Upcoming's heading can be scrolled out of sight.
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

interface TitleGaps {
  readonly lines: number
  /** From what is above (the group heading's label, or the divider over the entry) to the title's text. */
  readonly above: number
  /** From the title's text to the entry's divider. */
  readonly below: number
}

/** How far the entry `title`'s text sits from what is above and below it, by its line boxes. */
async function titleGaps(page: Page, title: string): Promise<TitleGaps> {
  return page.evaluate((text) => {
    const textRects = (node: Node): DOMRect[] => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return [...range.getClientRects()]
    }
    const heading = [...document.querySelectorAll('h3')].find((h) => h.textContent === text)!
    const item = heading.closest('li')!
    const lines = textRects(heading)
    const label = [...item.closest('section')!.querySelector('h2 button')!.childNodes].find(
      (node) => node.nodeType === Node.TEXT_NODE,
    )!
    const top = item.previousElementSibling
      ? item.getBoundingClientRect().top
      : Math.max(...textRects(label).map((rect) => rect.bottom))
    const divider =
      item.getBoundingClientRect().bottom - parseFloat(getComputedStyle(item).borderBottomWidth)
    return {
      lines: lines.length,
      above: lines[0]!.top - top,
      below: divider - lines.at(-1)!.bottom,
    }
  }, title)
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

test('the jump chips count each group and lead to it', async ({ page }) => {
  await openEvents(page)
  const chips = page.getByRole('navigation', { name: 'Event groups' }).getByRole('link')
  await expect(chips).toHaveText([
    `Recurring ${RECURRING_TITLES.length}`,
    `Upcoming ${EVENTS_TABLE_ONE_OFFS}`,
    `Past ${PAST_TITLES.length}`,
  ])
  await chips.filter({ hasText: 'Upcoming' }).click()
  await expect(page).toHaveURL(/\/events#events-upcoming$/)
  await expect(toggle(page, 'Upcoming')).toBeInViewport()

  // A jump is a history entry of the router's own: leaving and coming Back
  // shows Events again, not the page left.
  await page.getByRole('link', { name: 'Goals', exact: true }).first().click()
  await expect(page.getByRole('heading', { level: 1, name: 'Goals' })).toBeVisible({
    timeout: PAGE_READY_TIMEOUT_MS,
  })
  await page.goBack()
  await expect(page).toHaveURL(/\/events#events-upcoming$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Goals' })).toBeHidden()

  // A closed Past opens on the way.
  await chips.filter({ hasText: 'Past' }).click()
  await expect(page).toHaveURL(/\/events\?past=1#events-past$/)
  await expect(titlesOf(page, 'Past')).toHaveText(PAST_TITLES)
  await expect(toggle(page, 'Past')).toBeInViewport()
})

/** A jump chip, by its group. */
function chip(page: Page, group: GroupName): Locator {
  return page
    .getByRole('navigation', { name: 'Event groups' })
    .getByRole('link', { name: new RegExp(`^${group} \\d+$`) })
}

/** Holds every re-render of the list from here on, as a slow server would. */
async function slowNavigations(page: Page): Promise<void> {
  await page.route(/\/events\?/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, SLOW_NAVIGATION_MS))
    await route.continue()
  })
}

/** Picks a Type while its navigation is held, returning once the request is out. */
async function chooseSlowType(page: Page, option: string): Promise<void> {
  await slowNavigations(page)
  const sent = page.waitForRequest(/\/events\?.*type=/)
  await page.getByRole('combobox', { name: 'Type' }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
  await sent
}

test('a jump chip pressed while a filter is still on its way keeps the filter', async ({
  page,
}) => {
  await openEvents(page)
  await chooseSlowType(page, 'Repeating')
  await chip(page, 'Recurring').click()
  await expect(page).toHaveURL(/[?&]type=repeating/)
  await expect(page.getByRole('combobox', { name: 'Type' })).toHaveText('Repeating')
  await expectGroups(page, [`Recurring, ${RECURRING_TITLES.length}`, 'Past, 1'])
})

test('the chip for a closed Past keeps a filter still on its way', async ({ page }) => {
  await openEvents(page)
  await chooseSlowType(page, 'Repeating')
  await chip(page, 'Past').click()
  await expect(page).toHaveURL(/\/events\?type=repeating&past=1#events-past$/)
  await expect(page.getByRole('combobox', { name: 'Type' })).toHaveText('Repeating')
  await expect(titlesOf(page, 'Past')).toHaveText([EVENTS_TABLE_PAST_TITLES.course])
  await expect(toggle(page, 'Past')).toBeInViewport()
})

test('pressing the same jump chip again scrolls back to its group', async ({ page }) => {
  await page.setViewportSize(SHORT_DESKTOP)
  await openEvents(page)
  await chip(page, 'Upcoming').click()
  await expect(page).toHaveURL(/#events-upcoming$/)
  await expect(toggle(page, 'Upcoming')).toBeInViewport()

  await page.getByRole('heading', { level: 1, name: 'Events' }).scrollIntoViewIfNeeded()
  await expect(toggle(page, 'Upcoming')).not.toBeInViewport()
  await chip(page, 'Upcoming').click()
  await expect(toggle(page, 'Upcoming')).toBeInViewport()
})

test('a jump chip pressed by keyboard moves focus into its group', async ({ page }) => {
  await openEvents(page)
  for (const group of ['Upcoming', 'Past'] as const) {
    await chip(page, group).focus()
    await page.keyboard.press('Enter')
    const section = page.locator(`#events-${group.toLowerCase()}`)
    await expect(section).toBeFocused()
    // The keyboard user sees where focus went.
    await expect(section).not.toHaveCSS('box-shadow', 'none')
    await page.keyboard.press('Tab')
    await expect(toggle(page, group)).toBeFocused()
  }
})

test('Back and Forward step through a jump with the query kept', async ({ page }) => {
  // Instant scrolling, so each position is read where it ends up.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize(SHORT_DESKTOP)
  await openEvents(page, '/events?sort=name')
  // AppShell's main is the scroller, not the window.
  const scrollTop = (): Promise<number> => page.locator('main').evaluate((main) => main.scrollTop)
  expect(await scrollTop()).toBe(0)
  await chip(page, 'Upcoming').click()
  await expect(page).toHaveURL(/\/events\?sort=name#events-upcoming$/)
  const jumped = await scrollTop()
  expect(jumped).toBeGreaterThan(0)

  await page.goBack()
  await expect(page).toHaveURL(/\/events\?sort=name$/)
  await expect(page.getByRole('combobox', { name: 'Sort' })).toHaveText('Sort: Name')
  await expect.poll(scrollTop).toBe(0)
  await page.goForward()
  await expect(page).toHaveURL(/\/events\?sort=name#events-upcoming$/)
  await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_BY_NAME)
  await expect.poll(scrollTop).toBe(jumped)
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
  await choose(page, 'Type', 'Repeating', /[?&]type=repeating&past=1$/)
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
  await expect(mobility.getByText('2-week streak')).toBeVisible()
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
      await expect(habit.getByText('2-week streak')).toBeVisible()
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
    await choose(page, 'Type', 'Repeating', /[?&]type=repeating$/)
    await expect(titlesOf(page, 'Recurring')).toHaveText(RECURRING_TITLES)
    await expect(toggle(page, 'Upcoming')).toHaveCount(0)
    expect(await fitsWidth(page)).toEqual([true, true])
  })
})

test.describe('at a 1512px laptop width', () => {
  test.use({ viewport: LAPTOP, deviceScaleFactor: 2 })

  test('a two-line title sits centred in its entry, emoji-led or not, first or not', async ({
    page,
    eventsUser,
  }) => {
    await addUpcomingOneOffs(eventsUser.id, [LONG_EMOJI_TITLE, LONG_TITLE])
    await openEvents(page)
    // The emoji-led title leads Upcoming, right under the group heading.
    await expect(titlesOf(page, 'Upcoming').first()).toHaveText(LONG_EMOJI_TITLE)
    for (const title of [LONG_EMOJI_TITLE, LONG_TITLE]) {
      const gaps = await titleGaps(page, title)
      expect(gaps.lines, title).toBe(2)
      expect(
        Math.abs(gaps.above - gaps.below),
        `${title}: ${gaps.above}px above, ${gaps.below}px below`,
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
      const gaps = await titleGaps(page, EVENTS_TABLE_PAST_TITLES.swap)
      const title = await completed.getByRole('heading', { level: 3 }).boundingBox()
      expect(title).not.toBeNull()
      // Either on one line, or wrapped with most of the column to itself.
      expect(gaps.lines === 1 || title!.width > MIN_TITLE_PX).toBe(true)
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
// that day (cybond-specs#58). What the person should know first, a series from
// Google Calendar or two that start together, is told and blocks nothing
// (cybond-specs#90).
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

test('tells what merging does to a series from Google and to two that start together, and merges them', async ({
  page,
  eventsUser,
}) => {
  await seedMergePair(eventsUser.id, { sameStart: true, fromGoogle: true })
  await openEvents(page)
  const dialog = await openMerge(page)
  await previewMerge(dialog, [MERGE_PAIR_TITLES.laps, MERGE_PAIR_TITLES.drills])
  await expect(dialog.getByRole('list', { name: 'Good to know' }).getByRole('listitem')).toHaveText(
    [
      `“${MERGE_PAIR_TITLES.laps}” comes from Google Calendar. After this, Cybond is in charge of it, and later changes in Google no longer reach it. Marking it private in Google no longer makes it private here.`,
      /both start at the same time on Tuesday\. New sessions there are made for “.+” only\.$/,
    ],
  )
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(titlesOf(page, 'Recurring')).toHaveText([...RECURRING_TITLES, MERGED_NAME])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText('Merge undone')).toBeVisible()
  await expect(titlesOf(page, 'Recurring')).toHaveText([
    ...RECURRING_TITLES,
    MERGE_PAIR_TITLES.drills,
    MERGE_PAIR_TITLES.laps,
  ])
})

test.describe('the merge dialog on a 375px phone', () => {
  test.use({ viewport: PHONE })

  test('keeps the button and every control at 44px, in view', async ({ page, eventsUser }) => {
    await seedMergePair(eventsUser.id, { sameStart: true, fromGoogle: true })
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
    await expect(row.getByRole('listitem').filter({ hasText: '7:00 AM · 30m' })).toHaveCount(1)
    await expect(row.getByRole('listitem').filter({ hasText: /^2 variants$/ })).toHaveCount(1)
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
    await expect(dialog.getByRole('list', { name: 'Good to know' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
