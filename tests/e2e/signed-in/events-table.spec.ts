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

const PHONE = { width: 375, height: 812 } as const
const DESKTOP = { width: 1280, height: 800 } as const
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

/** Overflowing px of the document and of the `main` scroller (0 when none). */
async function horizontalOverflow(page: Page): Promise<readonly number[]> {
  return page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el ? el.scrollWidth - el.clientWidth : 0,
    ),
  )
}

test('pages the table 20 rows at a time, sorted by title', async ({ page }) => {
  await openEvents(page)
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
  await expect(firstTitle(page)).toHaveText(EVENTS_TABLE_TITLES.reading)
  await expect(page.getByText('Page 1 of 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Previous page' })).toHaveCount(0)

  await page.getByRole('link', { name: 'Next page' }).click()
  await expect(page).toHaveURL(/\/events\?page=2$/)
  await expect(bodyRows(page)).toHaveCount(LAST_PAGE_ROWS)
  await expect(page.getByText('Page 2 of 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0)
  await expect(
    page.getByRole('cell', { name: EVENTS_TABLE_TITLES.standup, exact: true }),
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
  await expect(header('Title')).toHaveAttribute('aria-sort', 'ascending')
  await expect(header('When')).not.toHaveAttribute('aria-sort')

  // A sort header is a link (it works before hydration and keeps the URL state).
  await header('Title').getByRole('link').click()
  await expect(page).toHaveURL(/[?&]dir=desc$/)
  await expect(header('Title')).toHaveAttribute('aria-sort', 'descending')
  await expect(firstTitle(page)).toHaveText(EVENTS_TABLE_TITLES.standup)

  await header('When').getByRole('link').click()
  await expect(page).toHaveURL(/[?&]sort=when$/)
  await expect(header('When')).toHaveAttribute('aria-sort', 'ascending')
  await expect(header('Title')).not.toHaveAttribute('aria-sort')
  await expect(firstTitle(page)).toHaveText(eventsTableOneOffTitle(1))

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

test('an ?edit= id that is not one of the viewer’s series is ignored', async ({ page }) => {
  await openEvents(page, '/events?edit=00000000-0000-4000-8000-000000000000')
  await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

for (const viewport of [PHONE, DESKTOP]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('has no sideways page overflow; the table scrolls in its own box', async ({ page }) => {
      await openEvents(page)
      await expect(bodyRows(page)).toHaveCount(PAGE_SIZE)
      expect(await horizontalOverflow(page)).toEqual([0, 0])
    })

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
