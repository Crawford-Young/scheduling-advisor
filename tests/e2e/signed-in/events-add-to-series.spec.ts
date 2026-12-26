import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { waitForFirstLoadSettled } from '../support/first-load'
import { waitForHydration } from '../support/hydration'
import {
  EVENTS_TABLE_ONE_OFFS,
  EVENTS_TABLE_TITLES,
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  eventsTableOneOffTitle,
  seedEventsTableUser,
  seriesOfUser,
  type EventsTableUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#46: one-off events are added to a series on /events, from a row
// or several from the header. They are listed under it, marked, and no longer
// as one-offs, until they are taken out or the series is deleted. Each test
// signs in as its OWN fresh user (`seedEventsTableUser`).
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

const COLD_ROUTE_TIMEOUT_MS = 90_000
const PAGE_READY_TIMEOUT_MS = 30_000
const SETTLE_TIMEOUT_MS = 10_000
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000
const MIN_TAP_PX = 44
// A 44px box can measure 43.9999 after fractional layout; that is not a smaller target.
const LAYOUT_ROUNDING_PX = 0.01
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const SERIES = EVENTS_TABLE_TITLES.mobility
const FIRST = eventsTableOneOffTitle(1)
const SECOND = eventsTableOneOffTitle(2)

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

async function openEvents(page: Page): Promise<void> {
  await page.goto('/events')
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible({
    timeout: PAGE_READY_TIMEOUT_MS,
  })
  await waitForHydration(page, 'h2 > button[aria-expanded]')
  await waitForFirstLoadSettled(page, COLD_ROUTE_TIMEOUT_MS)
}

const addDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Add to series' })
const deleteQuestion = (page: Page): Locator =>
  page.getByRole('alertdialog', { name: 'Delete this series?' })
const addButton = (page: Page, title: string): Locator =>
  page.getByRole('button', { name: `Add to series: ${title}`, exact: true })
const headerButton = (page: Page): Locator =>
  page.getByRole('button', { name: 'Add to series', exact: true })
const seriesToggle = (page: Page): Locator =>
  page.getByRole('button', { name: `Events, ${SERIES}`, exact: true })
const takeOutButton = (page: Page, title: string): Locator =>
  page.getByRole('button', { name: `Take out of series: ${title}`, exact: true })

/** The lines of the opened series' upcoming events. */
const upcomingLines = (page: Page): Locator =>
  page.getByRole('list', { name: 'Upcoming', exact: true }).locator(':scope > li')

/** The Upcoming group's list of one-offs, named with its count. */
const oneOffs = (page: Page, count: number): Locator =>
  page.getByRole('list', { name: `Upcoming, ${count}`, exact: true })

/** Presses `button` until `opened` shows: a press before hydration does nothing. */
async function pressUntil(button: Locator, opened: Locator): Promise<void> {
  await expect(async () => {
    if (!(await opened.isVisible())) await button.click()
    await expect(opened).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

/** Adds the event `title` to the series from its row. */
async function addFromRow(page: Page, title: string): Promise<void> {
  await pressUntil(addButton(page, title), addDialog(page))
  await addDialog(page).getByRole('radio', { name: SERIES }).click()
  await addDialog(page).getByRole('button', { name: 'Add', exact: true }).click()
  await expect(addDialog(page)).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
  await expect(addButton(page, title)).toHaveCount(0)
}

async function expectTapTarget(target: Locator): Promise<void> {
  const box = await target.boundingBox()
  expect(box?.height).toBeGreaterThanOrEqual(MIN_TAP_PX - LAYOUT_ROUNDING_PX)
}

/** No button of `dialog` runs into its side padding. */
async function expectInsidePadding(dialog: Locator): Promise<void> {
  const past = await dialog.evaluate((box) => {
    const edge = box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight)
    return Math.max(
      ...[...box.querySelectorAll('button')].map((b) => b.getBoundingClientRect().right - edge),
    )
  })
  expect(past).toBeLessThanOrEqual(LAYOUT_ROUNDING_PX)
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`adds one event, lists it under its series and asks about it on delete, ${theme}`, async ({
        page,
        eventsUser,
      }) => {
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openEvents(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expectTapTarget(addButton(page, FIRST))
        await expectTapTarget(headerButton(page))

        await pressUntil(addButton(page, FIRST), addDialog(page))
        await addDialog(page).getByRole('radio', { name: SERIES }).click()
        await expect(addDialog(page).getByRole('status')).toHaveText(
          'It won’t count toward the series’ weekly target.',
        )
        expect(await axeViolations(page)).toEqual([])
        await addDialog(page).getByRole('button', { name: 'Add', exact: true }).click()
        await expect(addDialog(page)).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
        await expect(page.getByText(`Added to “${SERIES}”`)).toBeVisible()
        await expect(oneOffs(page, EVENTS_TABLE_ONE_OFFS - 1)).not.toContainText(FIRST)
        await expect(headerButton(page)).toBeFocused()

        await pressUntil(seriesToggle(page), upcomingLines(page).first())
        const line = upcomingLines(page).filter({ hasText: FIRST })
        await expect(line.getByText('Added', { exact: true })).toBeVisible()
        await expect(upcomingLines(page).filter({ hasText: 'Added' })).toHaveCount(1)
        await expectTapTarget(takeOutButton(page, FIRST))
        expect(await axeViolations(page)).toEqual([])
        // Nothing runs off the side of the page.
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        )
        expect(overflow).toBeLessThanOrEqual(0)

        await page.getByRole('button', { name: `Delete series: ${SERIES}`, exact: true }).click()
        const question = deleteQuestion(page)
        await expect(question).toContainText('You added 1 event to this series.')
        await expect(question.getByRole('radio', { name: 'Keep the added event' })).toBeChecked()
        await expectInsidePadding(question)
        expect(await axeViolations(page)).toEqual([])
        await question.getByRole('button', { name: 'Keep its events' }).click()
        await expect(question).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
        await expect
          .poll(async () => (await seriesOfUser(eventsUser.id)).map(({ title }) => title), {
            timeout: SETTLE_TIMEOUT_MS,
          })
          .not.toContain(SERIES)
        const kept = (await eventsOfUser(eventsUser.id)).find(
          ({ id }) => id === eventsUser.firstOneOffId,
        )
        expect(kept).toMatchObject({ seriesId: null, status: 'pending' })
        await expect(addButton(page, FIRST)).toBeVisible()
      })
    }

    test('adds several by keyboard, and the toast’s Undo gives them back', async ({ page }) => {
      await openEvents(page)
      await expect(async () => {
        if (!(await addDialog(page).isVisible())) await headerButton(page).press('Enter')
        await expect(addDialog(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
      }).toPass()
      for (const title of [FIRST, SECOND]) {
        await addDialog(page)
          .getByRole('checkbox', { name: new RegExp(title) })
          .press('Space')
      }
      expect(await axeViolations(page)).toEqual([])
      await addDialog(page).getByRole('button', { name: 'Choose series' }).press('Enter')
      await expect(addDialog(page)).toContainText('Choose a series for 2 events.')
      await addDialog(page).getByRole('radio', { name: SERIES }).press('Space')
      await expect(addDialog(page).getByRole('status')).toHaveText(
        'They won’t count toward the series’ weekly target.',
      )
      await addDialog(page).getByRole('button', { name: 'Add', exact: true }).press('Enter')
      await expect(oneOffs(page, EVENTS_TABLE_ONE_OFFS - 2)).toBeVisible()

      await page.getByRole('button', { name: 'Undo', exact: true }).click()
      await expect(page.getByText('Undone')).toBeVisible()
      await expect(oneOffs(page, EVENTS_TABLE_ONE_OFFS)).toContainText(FIRST)
    })

    test('takes an event out of its series, and focus stays in the series', async ({ page }) => {
      await openEvents(page)
      await addFromRow(page, FIRST)
      await pressUntil(seriesToggle(page), takeOutButton(page, FIRST))
      await takeOutButton(page, FIRST).press('Enter')
      await expect(page.getByText(`Taken out of “${SERIES}”`)).toBeVisible()
      await expect(takeOutButton(page, FIRST)).toHaveCount(0)
      await expect(seriesToggle(page)).toBeFocused()
      await expect(addButton(page, FIRST)).toBeVisible()
    })

    test('deletes the added events with the series only when asked to', async ({
      page,
      eventsUser,
    }) => {
      await openEvents(page)
      await addFromRow(page, FIRST)
      await page.getByRole('button', { name: `Delete series: ${SERIES}`, exact: true }).click()
      const question = deleteQuestion(page)
      await question.getByRole('radio', { name: 'Delete the added event too' }).click()
      await question.getByRole('button', { name: 'Keep its events' }).click()
      await expect(question).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
      await expect
        .poll(async () => (await eventsOfUser(eventsUser.id)).map(({ id }) => id), {
          timeout: SETTLE_TIMEOUT_MS,
        })
        .not.toContain(eventsUser.firstOneOffId)
      await expect(addButton(page, SECOND)).toBeVisible()
    })
  })
}
