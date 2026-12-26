import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteEventOf,
  deleteSession,
  deleteUser,
  eventsOfUser,
  fixEventOf,
  importCalendarSyncedAt,
  seedGoogleImportUser,
  seedMovedImportedSession,
  sessionLevelsChosenBy,
  type StoredUserEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import {
  FAKE_GOOGLE_PRIMARY,
  FAKE_GOOGLE_READER,
  FAKE_GOOGLE_TEAM,
  FAKE_GOOGLE_TEAM_EVENTS,
  FAKE_GOOGLE_TEAM_PREFIX,
} from '../support/fake-google.mjs'
import { integrationRow } from '../support/integrations'

// cybond-specs#44 slice 3b: the Settings import picker end to end against the
// fake Google (support/fake-google.mjs). Each test signs in as its OWN fresh
// user (`seedGoogleImportUser`: a Google grant with the import scopes), so the
// seeded user's Settings, which other specs measure, never shows the section.
const test = base.extend<{ readonly userId: string }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 900 },
  userId: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const id = await seedGoogleImportUser()
      const token = await createSession(id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(id)
      await deleteSession(token)
      await deleteUser(id)
    },
    { auto: true },
  ],
})

const SETTLE_TIMEOUT_MS = 15_000
const THEMES = ['light', 'dark'] as const
const DAY_MS = 86_400_000
const SYNCED_BOTH = '2 calendars synced.'
/** The Team calendar's colour (#0B8043 in the fake Google) as the browser computes it (#674). */
const TEAM_CHIP_BACKGROUND = 'rgb(11, 128, 67)'
/** Clear of the chip's left edge, where a press is a click and never a resize. */
const CHIP_GRIP_INSET_PX = 12

function importSection(page: Page): Locator {
  return page.getByRole('region', { name: 'Import from Google Calendar' })
}

function calendarBox(page: Page, summary: string): Locator {
  return importSection(page).getByRole('checkbox', { name: summary, exact: true })
}

/** Opens Settings and waits for hydration, so the first click lands. */
async function openSettings(page: Page): Promise<void> {
  await page.goto('/settings#google-import')
  await expect(importSection(page)).toBeVisible()
  await page.waitForLoadState('networkidle')
}

async function loadCalendars(page: Page): Promise<void> {
  await importSection(page).getByRole('button', { name: 'Load calendars' }).click()
  await expect(importSection(page).getByRole('status')).toHaveText('Found 3 calendars.')
  await expect(calendarBox(page, FAKE_GOOGLE_TEAM.summary)).toBeVisible()
}

/** Ticks or unticks a calendar and waits until the refreshed page shows it saved. */
async function setPicked(page: Page, summary: string, picked: boolean): Promise<void> {
  const box = calendarBox(page, summary)
  await box.click()
  await expect(box).toHaveAttribute('aria-checked', String(picked))
  await expect(box).toBeEnabled({ timeout: SETTLE_TIMEOUT_MS })
}

async function syncNow(page: Page): Promise<void> {
  await importSection(page).getByRole('button', { name: 'Sync now' }).click()
  await expect(importSection(page).getByRole('status')).toHaveText(SYNCED_BOTH, {
    timeout: SETTLE_TIMEOUT_MS,
  })
}

/**
 * Waits for the sync a pick starts on its own (after the response), so it has
 * finished before the spec goes on and "Sync now" never meets its lease.
 */
async function pickSynced(userId: string, calendarId: string, after: number): Promise<void> {
  await expect
    .poll(async () => (await importCalendarSyncedAt(userId, calendarId))?.getTime() ?? 0, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBeGreaterThan(after)
}

async function teamEvents(userId: string): Promise<StoredUserEvent[]> {
  return (await eventsOfUser(userId)).filter((row) => row.title.startsWith(FAKE_GOOGLE_TEAM_PREFIX))
}

function titlesOf(rows: readonly StoredUserEvent[]): string[] {
  return rows.map((row) => row.title)
}

/** Tomorrow's day view (UTC), where the fake Google's Team events land. */
async function openTomorrow(page: Page, title: string): Promise<Locator> {
  const tomorrow = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${tomorrow}`)
  // The chip's name is the title, then a comma and the time range.
  const chip = page.getByRole('button', { name: new RegExp(`^${title}\\s*, \\d`) })
  await expect(chip).toBeVisible()
  // The route's reveal is a view transition; while it runs every press hits <html>.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  await page.waitForLoadState('networkidle')
  return chip
}

/** Opens the app's full edit dialog: the chip's popover, its Edit, then its short form's Save. */
async function openEditDialog(page: Page, chip: Locator, title: string): Promise<Locator> {
  const box = await chip.boundingBox()
  if (box === null) throw new Error(`${title} has no box`)
  await page.mouse.click(box.x + CHIP_GRIP_INSET_PX, box.y + box.height / 2)
  const popover = page.getByRole('dialog', { name: title, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  await popover.getByRole('button', { name: 'Save', exact: true }).click()
  const edit = page.getByRole('dialog', { name: 'Edit event' })
  await expect(edit).toBeVisible()
  return edit
}

test('pick, sync, delete, reselect and disconnect with remove', async ({ page, userId }) => {
  test.setTimeout(120_000)
  await openSettings(page)
  await loadCalendars(page)
  // Primary only by default; a read-only calendar can still be picked.
  await expect(calendarBox(page, FAKE_GOOGLE_PRIMARY.summary)).toBeChecked()
  await expect(calendarBox(page, FAKE_GOOGLE_TEAM.summary)).not.toBeChecked()
  await expect(calendarBox(page, FAKE_GOOGLE_READER.summary)).not.toBeChecked()
  await expect(calendarBox(page, FAKE_GOOGLE_READER.summary)).toBeEnabled()

  // A pick imports at once, before any "Sync now".
  await setPicked(page, FAKE_GOOGLE_TEAM.summary, true)
  await pickSynced(userId, FAKE_GOOGLE_TEAM.id, 0)
  expect(titlesOf(await teamEvents(userId))).toEqual(
    FAKE_GOOGLE_TEAM_EVENTS.map((event) => event.summary),
  )
  await syncNow(page)
  const imported = await teamEvents(userId)
  expect(titlesOf(imported)).toEqual(FAKE_GOOGLE_TEAM_EVENTS.map((event) => event.summary))

  // The imported events are on tomorrow's calendar.
  const tomorrow = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${tomorrow}`)
  for (const { summary } of FAKE_GOOGLE_TEAM_EVENTS) {
    await expect(page.getByText(summary).first()).toBeVisible()
  }

  // Deleted in Cybond, then the calendar unpicked and picked again: the
  // deleted one is not imported a second time, and nothing is doubled.
  const [deleted, kept, fixed] = imported as [StoredUserEvent, StoredUserEvent, StoredUserEvent]
  await deleteEventOf(userId, deleted.id)
  await openSettings(page)
  await setPicked(page, FAKE_GOOGLE_TEAM.summary, false)
  const repicked = Date.now()
  await setPicked(page, FAKE_GOOGLE_TEAM.summary, true)
  await pickSynced(userId, FAKE_GOOGLE_TEAM.id, repicked)
  expect(titlesOf(await teamEvents(userId))).toEqual([kept.title, fixed.title])
  await syncNow(page)
  expect(titlesOf(await teamEvents(userId))).toEqual([kept.title, fixed.title])

  // Disconnect, removing imported events: the one marked fixed stays.
  await fixEventOf(userId, fixed.id)
  const google = integrationRow(
    page.getByRole('region', { name: 'Integrations' }),
    'Google Calendar',
  )
  await google.getByRole('button', { name: 'Disconnect' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Disconnect Google Calendar?' })
  await expect(dialog.getByRole('radio', { name: 'Keep them in Cybond' })).toBeChecked()
  await dialog.getByRole('radio', { name: 'Remove upcoming ones' }).click()
  await dialog.getByRole('button', { name: 'Disconnect' }).click()
  await expect(google.getByText(/^Not connected\./)).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(importSection(page)).toHaveCount(0)
  await expect
    .poll(async () => titlesOf(await teamEvents(userId)), { timeout: SETTLE_TIMEOUT_MS })
    .toEqual([fixed.title])
})

for (const theme of THEMES) {
  test(`the import section has no axe violations in the ${theme} theme`, async ({ page }) => {
    test.setTimeout(60_000)
    // Seed the theme explicitly for both sides; never rely on the app default.
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await openSettings(page)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await loadCalendars(page)
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// scheduling-advisor#444, #452: the whole chain, from the link the sync wrote
// to the note in the edit dialog. The event is tomorrow's, pending and not
// fixed, so a Google change would rewrite it.
for (const theme of THEMES) {
  test(`an imported event's edit dialog says a Google change replaces it, with no axe violations in the ${theme} theme`, async ({
    page,
    userId,
  }) => {
    test.setTimeout(120_000)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await openSettings(page)
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await loadCalendars(page)
    await setPicked(page, FAKE_GOOGLE_TEAM.summary, true)
    await pickSynced(userId, FAKE_GOOGLE_TEAM.id, 0)

    const [{ summary }] = FAKE_GOOGLE_TEAM_EVENTS as [(typeof FAKE_GOOGLE_TEAM_EVENTS)[number]]
    const chip = await openTomorrow(page, summary)
    // #674, #681 m3: the chip is painted in the Team calendar's Google colour, on
    // the element around its button.
    await expect(chip.locator('xpath=..')).toHaveCSS('background-color', TEAM_CHIP_BACKGROUND)
    const edit = await openEditDialog(page, chip, summary)
    const note = edit.getByTestId('google-import-note')
    await expect(note).toBeVisible()
    await expect(note).toContainText('Imported from Google Calendar')
    const fixedSwitch = edit.getByRole('switch', { name: FIXED_SWITCH_LABEL, exact: true })
    await expect(fixedSwitch).toHaveAccessibleDescription(/Imported from Google Calendar/)
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })

    // Fixed on: the sync leaves a fixed row alone, so the note goes.
    await fixedSwitch.click()
    await expect(note).toBeEmpty()
  })
}

const MOVED_TITLE = 'E2E moved session'
/** A phone and a desktop width. */
const WIDTHS = [390, 1280] as const

/** Neither the page nor the dialog scrolls sideways. */
async function expectNoSidewaysScroll(dialog: Locator): Promise<void> {
  for (const element of [dialog, dialog.page().locator('html')]) {
    expect(
      await element.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(0)
  }
}

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    test(`a moved session can be kept private on purpose, ${width} px, ${theme} theme`, async ({
      page,
      userId,
    }) => {
      test.setTimeout(120_000)
      await page.setViewportSize({ width, height: 900 })
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await seedMovedImportedSession(userId, MOVED_TITLE)

      const chip = await openTomorrow(page, MOVED_TITLE)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      const edit = await openEditDialog(page, chip, MOVED_TITLE)
      const keep = edit.getByRole('button', { name: 'Keep private', exact: true })
      await expect(keep).toHaveAttribute('aria-pressed', 'false')
      await expect(keep).toHaveAccessibleDescription(
        'Keep private holds this session private when the series changes.',
      )
      await expectNoSidewaysScroll(edit)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      expect(await sessionLevelsChosenBy(userId)).toEqual([])

      await keep.focus()
      await page.keyboard.press('Space')
      await expect(keep).toHaveAttribute('aria-pressed', 'true')
      await expectNoSidewaysScroll(edit)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      await edit.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(edit).toBeHidden()
      await expect
        .poll(() => sessionLevelsChosenBy(userId), { timeout: SETTLE_TIMEOUT_MS })
        .toEqual(['private'])

      // Recorded: the next opening has nothing to offer.
      const again = await openEditDialog(page, await openTomorrow(page, MOVED_TITLE), MOVED_TITLE)
      await expect(again.getByRole('combobox', { name: 'Visibility' })).toBeVisible()
      await expect(again.getByRole('button', { name: 'Keep private' })).toHaveCount(0)
    })
  }
}
