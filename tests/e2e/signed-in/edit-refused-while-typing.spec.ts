import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  createSession,
  deleteSession,
  deleteUser,
  eventsTableOneOffTitle,
  executeRaw,
  seedEventsTableUser,
  setUse24h,
  type EventsTableUser,
} from '../support/database'
import { SESSION_COOKIE, SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON } from '../support/e2e-config'

// A save is refused because the row changed elsewhere while the form was open.
// The person goes on typing while the save is pending: what they typed stays,
// in the field they are in, and the other fields show the row stored now.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const WIDTHS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
] as const
const TYPED_LATER = 'Typed while saving'
const CARET = 5

test.use({ timezoneId: 'UTC' })

let user: EventsTableUser
let sessionToken: string | null = null

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  user = await seedEventsTableUser()
  await setUse24h(user.id, true)
  sessionToken = await createSession(user.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: sessionToken, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
})

test.afterEach(async () => {
  if (sessionToken === null) return
  await deleteSession(sessionToken)
  await deleteUser(user.id)
  sessionToken = null
})

/** What a refused save's answer carries, and a saved one's: the form's reads carry neither. */
const REFUSED = '"error":'
const SAVED = '"data":{"id":'

/** Waits for the page to be loaded again after a save's answer. */
type Reloaded = () => Promise<unknown>

/**
 * Does `act` and resolves on the server action answer that `carries`. A save's
 * result reaches the screen with the page loaded again, which the development
 * server can take longer over than an assertion waits.
 */
async function answered(page: Page, carries: string, act: () => Promise<void>): Promise<Reloaded> {
  const answer = page.waitForResponse(
    async (response) =>
      response.request().method() === 'POST' && (await response.text()).includes(carries),
  )
  const reload = page.waitForResponse(async (response) => {
    const request = response.request()
    if (request.method() !== 'GET' || request.headers().rsc === undefined) return false
    // Asked for once the answer had begun to arrive.
    const save = (await answer).request().timing()
    return request.timing().startTime >= save.startTime + save.responseStart
  })
  await act()
  await answer
  return async () => (await reload).finished()
}

async function saveAndReload(page: Page, dialog: Locator): Promise<void> {
  const reloaded = await answered(page, SAVED, () =>
    dialog.getByRole('button', { name: 'Save', exact: true }).click(),
  )
  await reloaded()
}

/** Holds the next server action until the answer is called. */
async function holdSave(page: Page): Promise<() => Promise<Reloaded>> {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  let held: () => void = () => undefined
  const arrived = new Promise<void>((resolve) => (held = resolve))
  await page.route('**/events**', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    held()
    await gate
    await page.unroute('**/events**')
    await route.fallback()
  })
  return () =>
    answered(page, REFUSED, async () => {
      await arrived
      release()
    })
}

const hour = (dialog: Locator, name: 'Start' | 'End'): Locator =>
  dialog.getByRole('spinbutton', { name: `${name} time hour` })

const twoDigits = (value: number): string => String(value % 24).padStart(2, '0')

const caretOf = (field: Locator): Promise<unknown> =>
  field.evaluate((input: HTMLInputElement) => [
    input === document.activeElement,
    input.selectionStart,
  ])

/**
 * Opens the one-off, moves its row four hours later elsewhere, then saves a
 * changed End, which is refused once the answer is called.
 */
async function saveOverMovedRow(
  page: Page,
): Promise<{ dialog: Locator; edit: Locator; answer: () => Promise<Reloaded> }> {
  const title = eventsTableOneOffTitle(1)
  await page.goto('/events')
  const edit = page.getByRole('button', { name: `Edit event: ${title}` })
  await page.waitForLoadState('networkidle')
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog).toBeVisible()
  await executeRaw(
    `update events set start_at = start_at + interval '4 hours', end_at = end_at + interval '4 hours' where user_id = '${user.id}' and title = '${title}'`,
  )
  const answer = await holdSave(page)
  await dialog.getByRole('spinbutton', { name: 'End time minute' }).fill('45')
  await dialog.getByRole('spinbutton', { name: 'End time minute' }).press('Tab')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  return { dialog, edit, answer }
}

/** Types in title and location, leaving the caret inside the location. */
async function typeOn(page: Page, dialog: Locator): Promise<Locator> {
  await dialog.getByRole('textbox', { name: 'Title' }).fill(TYPED_LATER)
  const location = dialog.getByRole('textbox', { name: 'Location' })
  await location.fill('Room 12 upstairs')
  await location.evaluate((input: HTMLInputElement, at) => input.setSelectionRange(at, at), CARET)
  await expect(location).toBeFocused()
  await page.waitForLoadState('domcontentloaded')
  return location
}

async function expectTypedKept(dialog: Locator, location: Locator): Promise<void> {
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(TYPED_LATER)
  await expect(location).toHaveValue('Room 12 upstairs')
  expect(await caretOf(location)).toEqual([true, CARET])
}

for (const viewport of WIDTHS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('keeps what is typed while a one-off save is refused', async ({ page }, testInfo) => {
      const title = eventsTableOneOffTitle(1)
      await page.goto('/events')
      const edit = page.getByRole('button', { name: `Edit event: ${title}` })
      await page.waitForLoadState('networkidle')
      await edit.click()
      const dialog = page.getByRole('dialog', { name: 'Edit event' })
      const opened = Number(await hour(dialog, 'Start').inputValue())
      await executeRaw(
        `update events set start_at = start_at + interval '4 hours', end_at = end_at + interval '4 hours' where user_id = '${user.id}' and title = '${title}'`,
      )
      const answer = await holdSave(page)
      await hour(dialog, 'End').fill(String((opened + 2) % 24))
      await hour(dialog, 'End').press('Tab')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      const location = await typeOn(page, dialog)
      const reload = await answer()

      await expect(page.getByText(/The time is now/)).toBeVisible()
      await reload()
      await expect(hour(dialog, 'Start')).toHaveValue(String((opened + 4) % 24).padStart(2, '0'))
      await expectTypedKept(dialog, location)
      await page.screenshot({ path: testInfo.outputPath('one-off.png') })
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()
      await expect(page.getByText(TYPED_LATER).first()).toBeVisible()
    })

    test('keeps what is typed while a series save is refused', async ({ page }, testInfo) => {
      await page.goto(`/events?edit=${user.seriesIds.standup}`)
      const dialog = page.getByRole('dialog', { name: 'Edit series' })
      await expect(dialog).toBeVisible()
      await page.waitForLoadState('networkidle')
      const opened = Number(await hour(dialog, 'Start').inputValue())
      await executeRaw(
        `update event_series set start_minutes = start_minutes + 60, description = 'Changed elsewhere', updated_at = now() where id = '${user.seriesIds.standup}'`,
      )
      const answer = await holdSave(page)
      await hour(dialog, 'Start').fill(String((opened + 3) % 24))
      await hour(dialog, 'Start').press('Tab')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      const location = await typeOn(page, dialog)
      const reload = await answer()
      await reload()

      await expect(dialog.getByRole('textbox', { name: 'Description' })).toHaveValue(
        'Changed elsewhere',
      )
      await expectTypedKept(dialog, location)
      await page.screenshot({ path: testInfo.outputPath('series.png') })
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()
      await expect(page.getByText(TYPED_LATER).first()).toBeVisible()
    })

    test('shows the start stored now in a one-off field nothing was typed in', async ({ page }) => {
      const title = eventsTableOneOffTitle(1)
      await page.goto('/events')
      const edit = page.getByRole('button', { name: `Edit event: ${title}` })
      await page.waitForLoadState('networkidle')
      await edit.click()
      const dialog = page.getByRole('dialog', { name: 'Edit event' })
      const opened = Number(await hour(dialog, 'Start').inputValue())
      await executeRaw(
        `update events set start_at = start_at + interval '4 hours', end_at = end_at + interval '4 hours' where user_id = '${user.id}' and title = '${title}'`,
      )
      const answer = await holdSave(page)
      await hour(dialog, 'End').fill(twoDigits(opened + 2))
      await hour(dialog, 'End').press('Tab')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await hour(dialog, 'Start').click()
      const reload = await answer()

      await expect(page.getByText(/The time is now/)).toBeVisible()
      await reload()
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await expect(hour(dialog, 'Start')).toBeFocused()
      await hour(dialog, 'Start').press('Tab')
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()

      await page.goto('/events')
      await page.waitForLoadState('networkidle')
      await edit.click()
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await expect(hour(dialog, 'End')).toHaveValue(twoDigits(opened + 4))
    })

    test('shows the start stored now in a series field nothing was typed in', async ({ page }) => {
      const url = `/events?edit=${user.seriesIds.standup}`
      await page.goto(url)
      const dialog = page.getByRole('dialog', { name: 'Edit series' })
      await expect(dialog).toBeVisible()
      await page.waitForLoadState('networkidle')
      // The End typed here is kept as a length, over the start stored now.
      const opened = Number(await hour(dialog, 'Start').inputValue())
      await executeRaw(
        `update event_series set start_minutes = start_minutes + 240, updated_at = now() where id = '${user.seriesIds.standup}'`,
      )
      const answer = await holdSave(page)
      await dialog.getByRole('textbox', { name: 'Title' }).fill(TYPED_LATER)
      await hour(dialog, 'End').fill(twoDigits(opened + 2))
      await hour(dialog, 'End').press('Tab')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await hour(dialog, 'Start').click()
      const reload = await answer()
      await reload()

      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await expect(hour(dialog, 'Start')).toBeFocused()
      await hour(dialog, 'Start').press('Tab')
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()

      await page.goto(url)
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await expect(hour(dialog, 'End')).toHaveValue(twoDigits(opened + 6))
      await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(TYPED_LATER)
    })

    test('types over a selected 24-hour start as over the one stored now', async ({ page }) => {
      const { dialog, edit, answer } = await saveOverMovedRow(page)
      const start = hour(dialog, 'Start')
      const opened = Number(await start.inputValue())
      await start.focus()
      await start.selectText()
      const reload = await answer()
      await reload()
      await expect(start).toHaveValue(twoDigits(opened + 4))

      await page.keyboard.type(twoDigits(opened + 6))
      await expect(start).toHaveValue(twoDigits(opened + 6))
      await start.press('Tab')
      await expect(start).toHaveValue(twoDigits(opened + 6))
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()

      await page.goto('/events')
      await page.waitForLoadState('networkidle')
      await edit.click()
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 6))
    })

    test('types over a selected 12-hour start as over the one stored now', async ({ page }) => {
      await setUse24h(user.id, false)
      const { dialog, edit, answer } = await saveOverMovedRow(page)
      const start = hour(dialog, 'Start')
      const opened = await start.inputValue()
      await start.focus()
      await start.selectText()
      const reload = await answer()
      await reload()
      await expect(start).not.toHaveValue(opened)

      const typed = (await start.inputValue()) === '3' ? '2' : '3'
      await page.keyboard.type(typed)
      await expect(start).toHaveValue(typed)
      await start.press('Tab')
      await expect(start).toHaveValue(typed)
      await saveAndReload(page, dialog)
      await expect(dialog).toBeHidden()

      await page.goto('/events')
      await page.waitForLoadState('networkidle')
      await edit.click()
      await expect(hour(dialog, 'Start')).toHaveValue(typed)
    })

    test('keeps the stored times under an end typed before the start stored now', async ({
      page,
    }) => {
      const title = eventsTableOneOffTitle(1)
      await page.goto('/events')
      await page.waitForLoadState('networkidle')
      await page.getByRole('button', { name: `Edit event: ${title}` }).click()
      const dialog = page.getByRole('dialog', { name: 'Edit event' })
      const opened = Number(await hour(dialog, 'Start').inputValue())
      await executeRaw(
        `update events set start_at = start_at + interval '4 hours', end_at = start_at + interval '5 hours' where user_id = '${user.id}' and title = '${title}'`,
      )
      const answer = await holdSave(page)
      await hour(dialog, 'End').fill(twoDigits(opened + 3))
      await hour(dialog, 'End').press('Tab')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await hour(dialog, 'End').fill(twoDigits(opened + 2))
      await hour(dialog, 'End').press('Tab')
      const reload = await answer()

      await expect(page.getByText(/The time is now/)).toBeVisible()
      await reload()
      await expect(hour(dialog, 'Start')).toHaveValue(twoDigits(opened + 4))
      await expect(hour(dialog, 'End')).toHaveValue(twoDigits(opened + 5))
      await expect(dialog.getByText('Ends the next day')).toHaveCount(0)
    })
  })
}
