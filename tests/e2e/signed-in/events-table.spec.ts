import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  EVENTS_TABLE_ONE_OFFS,
  EVENTS_TABLE_TITLES,
  createSession,
  deleteSession,
  deleteUser,
  eventsTableOneOffTitle,
  seedEventsTableUser,
  trackedFlags,
  type EventsTableUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#30: /events lists every series and one-off in one table with
// search, Type and Tracking filters, sort-link headers, a pager and a per-row
// track switch, all in the URL. Each test signs in as its OWN fresh user
// (`seedEventsTableUser`, 24 rows: two pages), so a toggle never touches rows
// another spec reads and the row counts are exact.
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

const PHONE_HEIGHT = 812
const PHONE = { width: 375, height: PHONE_HEIGHT } as const
// Narrow Android, iPhone mini/SE-class and Plus/Max-class widths, all below `sm`.
const PHONE_WIDTHS = [320, 375, 414] as const
const DESKTOP = { width: 1280, height: 800 } as const
const MIN_TAP_PX = 44
// A 44px box can measure 43.9999 after fractional layout; that is not a smaller target.
const LAYOUT_ROUNDING_PX = 0.01
const THEMES = ['light', 'dark'] as const
const PAGE_SIZE = 20
const TOTAL_ROWS = EVENTS_TABLE_ONE_OFFS + Object.keys(EVENTS_TABLE_TITLES).length
const LAST_PAGE_ROWS = TOTAL_ROWS - PAGE_SIZE
const SEARCH_MATCHES = ['One-off 20', 'One-off 21']
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long for the URL before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000

function bodyRows(page: Page): Locator {
  return page.locator('table tbody tr')
}

function firstTitle(page: Page): Locator {
  return bodyRows(page).first().locator('td').first()
}

async function openEvents(page: Page, path = '/events'): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible()
}

/** Picks a toolbar Select option, retried until hydration makes the trigger live. */
async function choose(page: Page, filter: string, option: string, url: RegExp): Promise<void> {
  await expect(async () => {
    await page.getByRole('combobox', { name: filter }).click()
    await page.getByRole('option', { name: option, exact: true }).click()
    await expect(page).toHaveURL(url, { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

/**
 * Clicks a link (a sort header or the pager) until the URL matches: a click
 * landing mid-hydration can be lost (seen on real Postgres runs). A repeat is
 * safe, because the link's href comes from the render the URL check still sees.
 */
async function follow(page: Page, link: Locator, url: RegExp): Promise<void> {
  await expect(async () => {
    await link.click()
    await expect(page).toHaveURL(url, { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

/** The phone layout's entries: one card per row, in the list named like the table. */
function cards(page: Page): Locator {
  return page.getByRole('list', { name: /^Your events: / }).getByRole('listitem')
}

/** The phone's card for `title`. */
function card(page: Page, title: string): Locator {
  return cards(page).filter({ has: page.getByRole('heading', { name: title, exact: true }) })
}

/** Whether the document and `main` both fit their width (no sideways scroll). */
async function fitsWidth(page: Page): Promise<readonly boolean[]> {
  return page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el ? el.scrollWidth <= el.clientWidth : false,
    ),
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

/** Overflowing px of the document and of the `main` scroller (0 when none). */
async function horizontalOverflow(page: Page): Promise<readonly number[]> {
  return page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el ? el.scrollWidth - el.clientWidth : 0,
    ),
  )
}

test('pages the table 20 rows at a time, by what comes next', async ({ page }) => {
  await openEvents(page)
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
  await expect(firstTitle(page)).toHaveText(eventsTableOneOffTitle(1))
  // A series sorts by its next session: all three fall on next week's Monday,
  // at 07:00, 09:30 and 21:00, among the daily one-offs.
  const titles = await bodyRows(page).locator('td:first-child').allInnerTexts()
  const rowOf = (title: string): number => titles.map((text) => text.trim()).indexOf(title)
  expect(rowOf(EVENTS_TABLE_TITLES.mobility)).toBeGreaterThan(0)
  expect(rowOf(EVENTS_TABLE_TITLES.standup)).toBeGreaterThan(rowOf(EVENTS_TABLE_TITLES.mobility))
  expect(rowOf(EVENTS_TABLE_TITLES.reading)).toBeGreaterThan(rowOf(EVENTS_TABLE_TITLES.standup))
  await expect(page.getByText('Page 1 of 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Previous page' })).toHaveCount(0)

  await follow(page, page.getByRole('link', { name: 'Next page' }), /\/events\?page=2$/)
  await expect(bodyRows(page)).toHaveCount(LAST_PAGE_ROWS)
  await expect(page.getByText('Page 2 of 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0)
  await expect(
    page.getByRole('cell', { name: eventsTableOneOffTitle(EVENTS_TABLE_ONE_OFFS), exact: true }),
  ).toBeVisible()

  await page.getByRole('link', { name: 'Previous page' }).click()
  await expect(page).toHaveURL(/\/events$/)
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
})

test('a page past the last shows the last page', async ({ page }) => {
  await openEvents(page, '/events?page=9')
  await expect(page.getByText('Page 2 of 2', { exact: true })).toBeVisible()
  await expect(bodyRows(page)).toHaveCount(LAST_PAGE_ROWS)
})

test('searches titles once typing pauses, back on page one', async ({ page }) => {
  await openEvents(page, '/events?page=2')
  const search = page.getByRole('searchbox', { name: 'Search events' })
  await expect(async () => {
    await search.fill('one-off 2')
    await expect(page).toHaveURL(/[?&]q=one-off(\+|%20)2$/, {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
  await expect(bodyRows(page)).toHaveCount(SEARCH_MATCHES.length)
  for (const title of SEARCH_MATCHES) {
    await expect(page.getByRole('cell', { name: title, exact: true })).toBeVisible()
  }
  await expect(page.getByRole('navigation', { name: 'Pages' })).toHaveCount(0)

  await search.fill('no such event')
  await expect(page.getByText('No events match this search and filters.')).toBeVisible()
  await page.getByRole('link', { name: 'Clear filters' }).click()
  await expect(page).toHaveURL(/\/events$/)
  await expect(search).toHaveValue('')
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
})

test('filters by type and by tracking', async ({ page }) => {
  await openEvents(page)
  await choose(page, 'Type', 'Repeating', /[?&]type=repeating$/)
  await expect(bodyRows(page)).toHaveCount(Object.keys(EVENTS_TABLE_TITLES).length)
  await expect(
    page.getByRole('cell', { name: eventsTableOneOffTitle(1), exact: true }),
  ).toHaveCount(0)

  await choose(page, 'Tracking', 'Not tracked', /[?&]type=repeating&tracking=untracked$/)
  await expect(bodyRows(page)).toHaveCount(1)
  await expect(firstTitle(page)).toHaveText(EVENTS_TABLE_TITLES.standup)

  await choose(page, 'Type', 'One-off', /[?&]type=one-off&tracking=untracked$/)
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
  await expect(firstTitle(page)).toHaveText(eventsTableOneOffTitle(1))

  await choose(page, 'Tracking', 'Tracked', /[?&]type=one-off&tracking=tracked$/)
  await expect(page.getByText('No events match this search and filters.')).toBeVisible()
})

test('sorts from the column header links, with aria-sort on the sorted column', async ({
  page,
}) => {
  await openEvents(page)
  const header = (name: string): Locator => page.getByRole('columnheader', { name })
  // The page opens on what comes next.
  await expect(header('When')).toHaveAttribute('aria-sort', 'ascending')
  await expect(header('Title')).not.toHaveAttribute('aria-sort')

  // A sort header is a link (it keeps the URL state).
  await follow(page, header('Title').getByRole('link'), /[?&]sort=title$/)
  await expect(header('Title')).toHaveAttribute('aria-sort', 'ascending')
  await expect(header('When')).not.toHaveAttribute('aria-sort')
  await expect(firstTitle(page)).toHaveText(EVENTS_TABLE_TITLES.reading)

  await follow(page, header('Title').getByRole('link'), /[?&]sort=title&dir=desc$/)
  await expect(header('Title')).toHaveAttribute('aria-sort', 'descending')
  await expect(firstTitle(page)).toHaveText(EVENTS_TABLE_TITLES.standup)

  // Back to "When", soonest first: the default view, so the bare path.
  await header('When').getByRole('link').click()
  await expect(page).toHaveURL(/\/events$/)
  await expect(header('When')).toHaveAttribute('aria-sort', 'ascending')
  await expect(firstTitle(page)).toHaveText(eventsTableOneOffTitle(1))

  await header('When').getByRole('link').click()
  await expect(page).toHaveURL(/[?&]dir=desc$/)
  await expect(header('When')).toHaveAttribute('aria-sort', 'descending')
  await expect(firstTitle(page)).toHaveText(eventsTableOneOffTitle(EVENTS_TABLE_ONE_OFFS))

  await header('Type').getByRole('link').click()
  await expect(page).toHaveURL(/[?&]sort=type$/)
  // Habits first (title order), then repeating events, then one-offs.
  await expect(bodyRows(page).nth(0).locator('td').first()).toHaveText(EVENTS_TABLE_TITLES.reading)
  await expect(bodyRows(page).nth(1).locator('td').first()).toHaveText(EVENTS_TABLE_TITLES.mobility)
  await expect(bodyRows(page).nth(2).locator('td').first()).toHaveText(EVENTS_TABLE_TITLES.standup)

  // The sort links are reachable and named by keyboard.
  await header('Title').getByRole('link').focus()
  await expect(header('Title').getByRole('link')).toBeFocused()
})

test('shows a habit’s week and its streak', async ({ page }) => {
  await openEvents(page)
  const row = bodyRows(page).filter({ hasText: EVENTS_TABLE_TITLES.mobility })
  await expect(row.getByText('1 of 3')).toBeVisible()
  await expect(row.getByText('2-week streak')).toBeVisible()
  const reading = bodyRows(page).filter({ hasText: EVENTS_TABLE_TITLES.reading })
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
  const oneOffRow = bodyRows(page).filter({ hasText: eventsTableOneOffTitle(1) })
  await expect(oneOffRow.getByText('Not done')).toBeVisible()
})

test('/habits redirects here and ?edit= opens that series’ edit dialog', async ({
  page,
  eventsUser,
}) => {
  await page.goto(`/habits?edit=${eventsUser.seriesIds.standup}`)
  await expect(page).toHaveURL(new RegExp(`/events\\?edit=${eventsUser.seriesIds.standup}$`))
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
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
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog).toBeVisible()

  // Escape is a no-op until hydration; retry until the dialog really closes.
  await expect(async () => {
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await expect(page).not.toHaveURL(/[?&]edit=/)

  // The way a user follows it again: global search's Habits group, which
  // lists tracked series only (mobility is tracked; standup is not).
  const search = page.getByRole('combobox', { name: 'Global search' })
  await search.fill(EVENTS_TABLE_TITLES.mobility)
  // The same title also lists its occurrences under Events (they go to the
  // calendar), so pick the one in the Habits group.
  await page
    .getByRole('group', { name: 'Habits' })
    .getByRole('option', { name: EVENTS_TABLE_TITLES.mobility })
    .click()
  await expect(page).toHaveURL(editUrl)
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(
    EVENTS_TABLE_TITLES.mobility,
  )
})

test('an ?edit= id that is not one of the viewer’s series is ignored', async ({ page }) => {
  await openEvents(page, '/events?edit=00000000-0000-4000-8000-000000000000')
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

for (const width of PHONE_WIDTHS) {
  test.describe(`on a ${width}px phone`, () => {
    test.use({ viewport: { width, height: PHONE_HEIGHT } })

    test('shows each entry as a card with its switch and actions in view, no sideways scroll', async ({
      page,
    }) => {
      await openEvents(page)
      await expect(cards(page)).toHaveCount(PAGE_SIZE)
      await expect(page.locator('table')).toBeHidden()
      expect(await fitsWidth(page)).toEqual([true, true])

      const habit = card(page, EVENTS_TABLE_TITLES.mobility)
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
      const oneOff = card(page, eventsTableOneOffTitle(1))
      for (const name of ['Edit event', 'Delete event']) {
        await expectTapTargetInView(
          page,
          oneOff.getByRole('button', { name: `${name}: ${eventsTableOneOffTitle(1)}` }),
        )
      }
    })

    // A middle page's Previous, count and Next need ~300px, over a 320px phone's
    // 288: the count gets its own line above the links, so no width squeezes it.
    test('puts the pager’s page count on its own line above the page links', async ({ page }) => {
      await openEvents(page, '/events?page=2')
      const pager = page.getByRole('navigation', { name: 'Pages' })
      const count = await pager.getByText('Page 2 of 2', { exact: true }).boundingBox()
      const previous = pager.getByRole('link', { name: 'Previous page' })
      const link = await previous.boundingBox()
      expect(count).not.toBeNull()
      expect(link).not.toBeNull()
      expect(count!.y + count!.height).toBeLessThanOrEqual(link!.y)
      await expectTapTargetInView(page, previous)
      expect(await fitsWidth(page)).toEqual([true, true])
    })
  })
}

test.describe('on a 375px phone', () => {
  test.use({ viewport: PHONE })

  test('the card switch saves and survives a reload', async ({ page, eventsUser }) => {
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
    await expect(card(page, eventsTableOneOffTitle(1)).getByText('Not done')).toBeVisible()
  })

  test('sorts from the sort row and filters from the wrapped toolbar', async ({ page }) => {
    await openEvents(page)
    const sort = page.getByRole('navigation', { name: 'Sort' })
    await expect(sort.getByRole('link', { name: 'When, soonest first' })).toHaveAttribute(
      'aria-current',
      'true',
    )
    await expect(cards(page).first().getByRole('heading')).toHaveText(eventsTableOneOffTitle(1))
    await follow(page, sort.getByRole('link', { name: 'Title' }), /[?&]sort=title$/)
    await expect(sort.getByRole('link', { name: 'Title, A to Z' })).toBeVisible()
    await expect(cards(page).first().getByRole('heading')).toHaveText(EVENTS_TABLE_TITLES.reading)

    await choose(page, 'Type', 'Repeating', /[?&]type=repeating&sort=title$/)
    await expect(cards(page)).toHaveCount(Object.keys(EVENTS_TABLE_TITLES).length)
    expect(await fitsWidth(page)).toEqual([true, true])
  })
})

for (const viewport of [PHONE, DESKTOP]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    if (viewport === DESKTOP) {
      test('has no sideways page overflow; the table scrolls in its own box', async ({ page }) => {
        await openEvents(page)
        await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
        expect(await horizontalOverflow(page)).toEqual([0, 0])
      })
    }

    for (const theme of THEMES) {
      test(`has no WCAG AA axe violations in the ${theme} theme`, async ({ page }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openEvents(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}
