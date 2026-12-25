import type { BrowserContext, Locator, Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { ALL_DAY_TEMPLATE_DURATION_MINUTES } from '@/lib/event-templates'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { axeViolations } from '../support/axe'
import { backGuardGone } from '../support/back-guard'
import {
  createSession,
  deleteSession,
  deleteUser,
  eventsWithDetailsOf,
  seedGear,
  seedGoalsUser,
  seedTemplates,
  seedTemplateSourceEvent,
  setEventAllDay,
  setUse24h,
  templatesOf,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// My templates (cybond-specs#31 slice 1) on the real database: save a stored
// event as a template from its edit dialog and create a new event from it in
// the new-event dialog; then the Templates page (#828), reached from the
// sidebar, makes, edits, renames and deletes one. The template is re-read from
// the event row by the action, and the owner-bound writes (the details jsonb
// among them) run on Postgres, so only a spec here proves the round trip. Each test
// signs in as its own fresh user (first run and sharing setup done, 24-hour
// clock), so no test reads another's rows; the user is deleted afterwards.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
// The source event sits two days ahead, so it is upcoming and asks for no check-in.
const DAYS_AHEAD = 2
const SOURCE_START_HOUR_UTC = 10
const SOURCE_LENGTH_MINUTES = 45
const NEW_EVENT_START_HOUR = 9
// An all-day event is stored as 00:00 to 23:59 of its day.
const ALL_DAY_END_MINUTES = 23 * 60 + 59
// A press this far in from a chip's left edge lands on its title, below the
// quick-action cluster across the chip's top.
const CHIP_GRIP_INSET_PX = 12

const SOURCE_TITLE = 'Leg day session'
const UNSAVED_TITLE = 'Not saved yet'
const TEMPLATE_NAME = 'Leg day'
const RENAMED = 'Leg day, short'
const ALL_DAY_TEMPLATE_NAME = 'Leg day, all day'
const EMPTY_TITLE = 'No templates yet.'
const EMPTY_HINT = 'Choose New template or Browse templates, or Save as template on an event.'
const SIDEBAR = 'aside[aria-label="Main sidebar"]'
// The template the Templates page test makes, then edits.
const MADE_NAME = 'Evening stretch'
const MADE_TITLE = 'Stretch and breathe'
const MADE_LENGTH = 20
const MADE_COLOR = 'blue'
const MADE_CHECKLIST_LABEL = 'Mat work'
const MADE_ITEMS = ['Hamstrings', 'Hips'] as const
const EDITED_TITLE = 'Long stretch'
const EDITED_LENGTH = 35
const EDITED_COLOR = 'violet'
const EDITED_ITEM = 'Shoulders'
const EDITED_NOTE = 'Slow breaths between holds'
// Gear: one item listed, one a template needs that is not.
const OWNED_GEAR = 'Yoga mat'
const MISSING_GEAR = 'Bench'
const GEAR_MARKER = `Needs: ${MISSING_GEAR}`
const MIN_TARGET_PX = 44
// The official template the Browse tests use (src/lib/official-templates.ts).
const OFFICIAL_NAME = 'Dumbbell full body'
const OFFICIAL_TITLE = 'Full-body strength'
const OFFICIAL_USE_PATH = '/calendar?template=dumbbell-full-body'
const OFFICIAL_CHECKLIST = 'Circuit'
const OFFICIAL_ITEM = 'Goblet squat, 3 × 10'
const OFFICIAL_MARKER = 'Needs: Dumbbells'
const OFFICIAL_LENGTH = 45
const UNBROKEN_NAME = 'W'.repeat(60)
const UNBROKEN_PLAIN_NAME = 'M'.repeat(60)
const NOTE_TEXT = 'Warm up for ten minutes'
const CHECKLIST_LABEL = 'Kit'
const CHECKLIST_ITEMS = ['Water', 'Towel'] as const
const SOURCE_DETAILS: readonly DetailBlock[] = [
  { id: 'note-1', kind: 'note', text: NOTE_TEXT, shared: false },
  {
    id: 'checklist-1',
    kind: 'checklist',
    label: CHECKLIST_LABEL,
    items: CHECKLIST_ITEMS.map((text, index) => ({ id: `item-${index}`, text, done: false })),
    shared: false,
  },
]

type Theme = (typeof THEMES)[number]

test.use({ timezoneId: E2E_TIMEZONE })

let userId: string | null = null
let sessionToken: string | null = null

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  userId = (await seedGoalsUser()).id
  // A 24-hour clock, so the time fields read back without an AM/PM switch.
  await setUse24h(userId, true)
  sessionToken = await signIn(context, baseURL, userId)
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  if (userId !== null) await deleteUser(userId)
  userId = null
  sessionToken = null
})

async function signIn(
  context: BrowserContext,
  baseURL: string | undefined,
  id: string,
): Promise<string> {
  const token = await createSession(id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  return token
}

function me(): string {
  if (userId === null) throw new Error('No signed-in user; beforeEach did not run')
  return userId
}

/** The source event's day: DAYS_AHEAD from today, at midnight UTC. */
function sourceDay(): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAYS_AHEAD * DAY_MS
}

async function seedSourceEvent(): Promise<string> {
  const start = sourceDay() + SOURCE_START_HOUR_UTC * 60 * MINUTE_MS
  return seedTemplateSourceEvent(me(), {
    title: SOURCE_TITLE,
    startAt: new Date(start),
    endAt: new Date(start + SOURCE_LENGTH_MINUTES * MINUTE_MS),
    color: 'green',
    details: SOURCE_DETAILS,
  })
}

async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
}

async function settle(page: Page): Promise<void> {
  // The route's reveal is a view transition; while it runs every press hits <html>.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  await page.waitForLoadState('networkidle')
}

/** The day view of the source event's day, settled. */
async function openSourceDay(page: Page, target: Locator = chip(page)): Promise<void> {
  const date = new Date(sourceDay()).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=day&date=${date}`)
  await expect(target).toBeVisible()
  await settle(page)
}

/** The source event's chip (its name is the title, then a comma and the time range). */
function chip(page: Page): Locator {
  return page.getByRole('button', { name: new RegExp(`^${SOURCE_TITLE}\\s*, \\d`) })
}

/** The source event's chip in the all-day row: a button named by the title alone. */
function allDayChip(page: Page): Locator {
  return page.getByRole('button', { name: SOURCE_TITLE, exact: true })
}

/** Opens the app's full edit dialog: the chip's popover, its Edit, then its short form's Save. */
async function openEditDialog(page: Page): Promise<Locator> {
  const box = await chip(page).boundingBox()
  if (box === null) throw new Error(`${SOURCE_TITLE} has no box`)
  await page.mouse.click(box.x + CHIP_GRIP_INSET_PX, box.y + box.height / 2)
  const popover = page.getByRole('dialog', { name: SOURCE_TITLE, exact: true })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()
  await popover.getByRole('button', { name: 'Save', exact: true }).click()
  const edit = page.getByRole('dialog', { name: 'Edit event' })
  await expect(edit).toBeVisible()
  return edit
}

async function openNewEventDialog(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Event', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog).toBeVisible()
  return dialog
}

async function openTemplateMenu(page: Page, dialog: Locator): Promise<Locator> {
  await dialog.getByRole('button', { name: 'Add from template' }).click()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('group', { name: 'My templates' })).toBeVisible()
  return menu
}

/** The Templates page, settled; its main landmark holds the list and its controls. */
async function openTemplatesPage(page: Page): Promise<Locator> {
  await page.goto('/templates')
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { level: 1, name: 'Templates' })).toBeVisible()
  await settle(page)
  return main
}

async function openBrowsePage(page: Page): Promise<Locator> {
  await page.goto('/templates/browse')
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { level: 1, name: 'Browse templates' })).toBeVisible()
  await settle(page)
  return main
}

async function openPreview(page: Page): Promise<Locator> {
  const trigger = page.getByRole('main').getByRole('button', { name: `Preview ${OFFICIAL_NAME}` })
  return openTemplateDialog(page, trigger, OFFICIAL_NAME)
}

/** Opens a template dialog by pressing `trigger`, retried: a press before hydration is lost. */
async function openTemplateDialog(page: Page, trigger: Locator, title: string): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: title })
  await expect(async () => {
    if (!(await dialog.isVisible())) await trigger.click({ timeout: 2_000 })
    await expect(dialog).toBeVisible({ timeout: 2_000 })
  }).toPass()
  return dialog
}

async function setTime(
  dialog: Locator,
  field: string,
  hour: number,
  minute: number,
): Promise<void> {
  const hourInput = dialog.getByRole('spinbutton', { name: `${field} hour` })
  await hourInput.fill(String(hour))
  await hourInput.press('Tab')
  const minuteInput = dialog.getByRole('spinbutton', { name: `${field} minute` })
  await minuteInput.fill(String(minute))
  await minuteInput.press('Tab')
}

async function expectTime(
  dialog: Locator,
  field: string,
  hour: number,
  minute: number,
): Promise<void> {
  await expect(dialog.getByRole('spinbutton', { name: `${field} hour` })).toHaveAttribute(
    'aria-valuenow',
    String(hour),
  )
  await expect(dialog.getByRole('spinbutton', { name: `${field} minute` })).toHaveAttribute(
    'aria-valuenow',
    String(minute),
  )
}

async function expectTapTarget(control: Locator): Promise<void> {
  await control.scrollIntoViewIfNeeded()
  const box = await control.boundingBox()
  if (box === null) throw new Error('The control has no box')
  expect(box.height).toBeGreaterThanOrEqual(MIN_TARGET_PX)
  expect(box.width).toBeGreaterThanOrEqual(MIN_TARGET_PX)
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  // Retried briefly: an element still mid reveal-fade reads as low contrast.
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('saves an event as a template, makes a new event from it, then renames and deletes it on the Templates page', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
    const sourceId = await seedSourceEvent()
    await openSourceDay(page)

    // Save as template: the name starts as the event's title. An unsaved title
    // edit shows whether Enter in the name field also submitted the event form.
    const edit = await openEditDialog(page)
    await edit.getByRole('textbox', { name: 'Title' }).fill(UNSAVED_TITLE)
    await edit.getByRole('button', { name: 'Save as template' }).click()
    const name = edit.getByRole('textbox', { name: 'Template name' })
    await expect(name).toHaveValue(SOURCE_TITLE)
    await name.fill(TEMPLATE_NAME)
    await name.press('Enter')
    await expect(edit.getByTestId('save-template-status')).toHaveText(
      `Saved "${TEMPLATE_NAME}" to My templates`,
    )
    await expect
      .poll(() => templatesOf(me()), { timeout: SETTLE_TIMEOUT_MS })
      .toMatchObject([
        {
          name: TEMPLATE_NAME,
          title: SOURCE_TITLE,
          durationMinutes: SOURCE_LENGTH_MINUTES,
          allDay: false,
          color: 'green',
          details: SOURCE_DETAILS,
        },
      ])
    // Saving a template writes nothing to the event: Enter saved the template only.
    await expect(edit).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(edit).toBeHidden()
    expect(
      (await eventsWithDetailsOf(me())).map((event) => ({ id: event.id, title: event.title })),
    ).toEqual([{ id: sourceId, title: SOURCE_TITLE }])

    // A new event from it: title, length and blocks filled in, nothing saved until Save.
    const dialog = await openNewEventDialog(page)
    await setTime(dialog, 'Start time', NEW_EVENT_START_HOUR, 0)
    const menu = await openTemplateMenu(page, dialog)
    await expect(menu.getByRole('group', { name: 'Built-in' })).toBeVisible()
    await menu.getByRole('menuitem', { name: TEMPLATE_NAME, exact: true }).click()
    await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(SOURCE_TITLE)
    await expectTime(dialog, 'End time', NEW_EVENT_START_HOUR, SOURCE_LENGTH_MINUTES)
    await expect(dialog.getByRole('textbox', { name: 'Note 1 text' })).toHaveValue(NOTE_TEXT)
    await expect(dialog.getByRole('textbox', { name: 'Checklist 1 label' })).toHaveValue(
      CHECKLIST_LABEL,
    )
    for (const [index, item] of CHECKLIST_ITEMS.entries()) {
      await expect(
        dialog.getByRole('textbox', { name: `Checklist 1 item ${index + 1}`, exact: true }),
      ).toHaveValue(item)
    }
    expect(await eventsWithDetailsOf(me())).toHaveLength(1)

    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
    await backGuardGone(page)
    await expect.poll(async () => (await eventsWithDetailsOf(me())).length).toBe(2)
    const made = (await eventsWithDetailsOf(me())).find((event) => event.id !== sourceId)
    if (made === undefined) throw new Error('The new event was not stored')
    expect(made).toMatchObject({ title: SOURCE_TITLE, color: 'green', allDay: false })
    expect((made.endAt?.getTime() ?? 0) - (made.startAt?.getTime() ?? 0)).toBe(
      SOURCE_LENGTH_MINUTES * MINUTE_MS,
    )
    expect(made.startAt?.getUTCHours()).toBe(NEW_EVENT_START_HOUR)
    expect(made.details).toMatchObject([
      { kind: 'note', text: NOTE_TEXT },
      {
        kind: 'checklist',
        label: CHECKLIST_LABEL,
        items: CHECKLIST_ITEMS.map((text) => ({ text })),
      },
    ])
    // The blocks got fresh ids, so the two events share none.
    const sourceIds = SOURCE_DETAILS.map((block) => block.id)
    for (const block of made.details) expect(sourceIds).not.toContain(block.id)

    // The Templates page: rename, then delete.
    const section = await openTemplatesPage(page)
    await section.getByRole('button', { name: `Rename ${TEMPLATE_NAME}` }).click()
    const field = section.getByRole('textbox', { name: 'Template name' })
    await expect(field).toBeFocused()
    await field.fill(RENAMED)
    await field.press('Enter')
    await expect(section.getByRole('status')).toHaveText(`Renamed to ${RENAMED}`)
    await expect(section.getByRole('button', { name: `Rename ${RENAMED}` })).toBeFocused()
    await expect
      .poll(async () => (await templatesOf(me())).map((row) => row.name))
      .toEqual([RENAMED])

    await page.reload()
    await expect(section.getByRole('button', { name: `Rename ${RENAMED}` })).toBeVisible()
    await section.getByRole('button', { name: `Delete ${RENAMED}` }).click()
    const confirm = page.getByRole('alertdialog', { name: `Delete "${RENAMED}"?` })
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirm).toBeHidden()
    await expect(section.getByRole('status')).toHaveText(`Deleted ${RENAMED}`)
    // Focus lands on the panel's wrapper, which outlives the deleted row.
    const empty = section.locator('[data-focus-key]', { hasText: EMPTY_TITLE })
    await expect(empty).toContainText(EMPTY_HINT)
    await expect(empty).toBeFocused()
    await expect.poll(() => templatesOf(me())).toEqual([])
    // The events made from it stay as they are.
    expect(await eventsWithDetailsOf(me())).toHaveLength(2)
  })

  test('saves an all-day event as an all-day template, and a new event made from it is all-day (#368)', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
    const sourceId = await seedSourceEvent()
    const day = sourceDay()
    await setEventAllDay(sourceId, {
      startAt: new Date(day),
      endAt: new Date(day + ALL_DAY_END_MINUTES * MINUTE_MS),
    })
    const source = allDayChip(page)
    await openSourceDay(page, source)

    // The all-day row's chip is a button (#871) that opens the edit dialog itself.
    await source.click()
    const edit = page.getByRole('dialog', { name: 'Edit event' })
    await expect(edit).toBeVisible()
    await expect(edit.getByRole('switch', { name: 'All day' })).toBeChecked()
    await edit.getByRole('button', { name: 'Save as template' }).click()
    const name = edit.getByRole('textbox', { name: 'Template name' })
    await name.fill(ALL_DAY_TEMPLATE_NAME)
    await name.press('Enter')
    await expect(edit.getByTestId('save-template-status')).toHaveText(
      `Saved "${ALL_DAY_TEMPLATE_NAME}" to My templates`,
    )
    // The template stays all-day: the flag, and the whole day as its length.
    await expect
      .poll(() => templatesOf(me()), { timeout: SETTLE_TIMEOUT_MS })
      .toMatchObject([
        {
          name: ALL_DAY_TEMPLATE_NAME,
          title: SOURCE_TITLE,
          durationMinutes: ALL_DAY_TEMPLATE_DURATION_MINUTES,
          allDay: true,
          color: 'green',
          details: SOURCE_DETAILS,
        },
      ])
    await page.keyboard.press('Escape')
    await expect(edit).toBeHidden()
    // The dialog opened from code, so the app hands focus back to the chip (WCAG 2.4.3).
    await expect(source).toBeFocused()

    // Applying it turns All day on in the new-event dialog, and Save stores an all-day event.
    const dialog = await openNewEventDialog(page)
    const allDay = dialog.getByRole('switch', { name: 'All day' })
    await expect(allDay).not.toBeChecked()
    const menu = await openTemplateMenu(page, dialog)
    await menu.getByRole('menuitem', { name: ALL_DAY_TEMPLATE_NAME, exact: true }).click()
    await expect(allDay).toBeChecked()
    await expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue(SOURCE_TITLE)
    await expect(dialog.getByRole('textbox', { name: 'Note 1 text' })).toHaveValue(NOTE_TEXT)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
    await backGuardGone(page)
    await expect.poll(async () => (await eventsWithDetailsOf(me())).length).toBe(2)
    const made = (await eventsWithDetailsOf(me())).find((event) => event.id !== sourceId)
    if (made === undefined) throw new Error('The new event was not stored')
    expect(made).toMatchObject({ title: SOURCE_TITLE, color: 'green', allDay: true })
    expect(made.startAt?.getUTCHours()).toBe(0)
    expect(made.startAt?.getUTCMinutes()).toBe(0)
    expect((made.endAt?.getTime() ?? 0) - (made.startAt?.getTime() ?? 0)).toBe(
      ALL_DAY_END_MINUTES * MINUTE_MS,
    )

    // The Templates page says so instead of a length.
    const section = await openTemplatesPage(page)
    await expect(section.getByText(`${SOURCE_TITLE} · All day`)).toBeVisible()
  })

  test('the sidebar opens Templates, where a new template is made, then edited, and its edits survive a reload', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
    await page.goto('/calendar')
    const sidebarLink = page.locator(SIDEBAR).getByRole('link', { name: 'Templates', exact: true })
    await expect(async () => {
      if (!page.url().endsWith('/templates')) await sidebarLink.click({ timeout: 2_000 })
      await expect(page).toHaveURL(/\/templates$/, { timeout: 2_000 })
    }).toPass()
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { level: 1, name: 'Templates' })).toBeVisible()
    await expect(sidebarLink).toHaveAttribute('aria-current', 'page')
    await expect(main.getByText(EMPTY_TITLE)).toBeVisible()
    await expect(main.getByText(EMPTY_HINT)).toBeVisible()
    await settle(page)

    // Create: name, title, length, colour and a checklist.
    const create = await openTemplateDialog(
      page,
      main.getByRole('button', { name: 'New template' }),
      'New template',
    )
    await create.getByRole('textbox', { name: 'Name' }).fill(MADE_NAME)
    await create.getByRole('textbox', { name: 'Title', exact: true }).fill(MADE_TITLE)
    await create.getByLabel('Length in minutes').fill(String(MADE_LENGTH))
    await create.getByRole('button', { name: `Color: ${MADE_COLOR}` }).click()
    await create.getByRole('button', { name: 'Add checklist' }).click()
    await create.getByRole('textbox', { name: 'Checklist 1 label' }).fill(MADE_CHECKLIST_LABEL)
    await create
      .getByRole('textbox', { name: 'Checklist 1 item 1', exact: true })
      .fill(MADE_ITEMS[0])
    await create.getByRole('button', { name: 'Add item to Checklist 1' }).click()
    await create
      .getByRole('textbox', { name: 'Checklist 1 item 2', exact: true })
      .fill(MADE_ITEMS[1])
    await create.getByRole('button', { name: 'Save template' }).click()
    await expect(create).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
    await expect(main.getByRole('status')).toHaveText(`Created ${MADE_NAME}`)
    await expect(main.getByText(`${MADE_TITLE} · ${MADE_LENGTH} min`)).toBeVisible()
    await expect
      .poll(() => templatesOf(me()), { timeout: SETTLE_TIMEOUT_MS })
      .toMatchObject([
        {
          name: MADE_NAME,
          title: MADE_TITLE,
          durationMinutes: MADE_LENGTH,
          color: MADE_COLOR,
          details: [
            {
              kind: 'checklist',
              label: MADE_CHECKLIST_LABEL,
              items: MADE_ITEMS.map((text) => ({ text, done: false })),
            },
          ],
        },
      ])

    // Edit: title, length, colour and details (an item changed, a note added).
    const edit = await openTemplateDialog(
      page,
      main.getByRole('button', { name: `Edit ${MADE_NAME}` }),
      'Edit template',
    )
    await expect(edit.getByRole('textbox', { name: 'Name' })).toHaveValue(MADE_NAME)
    await edit.getByRole('textbox', { name: 'Title', exact: true }).fill(EDITED_TITLE)
    await edit.getByLabel('Length in minutes').fill(String(EDITED_LENGTH))
    await edit.getByRole('button', { name: `Color: ${EDITED_COLOR}` }).click()
    await edit.getByRole('textbox', { name: 'Checklist 1 item 2', exact: true }).fill(EDITED_ITEM)
    await edit.getByRole('button', { name: 'Add note' }).click()
    await edit.getByRole('textbox', { name: 'Note 1 text' }).fill(EDITED_NOTE)
    await edit.getByRole('button', { name: 'Save template' }).click()
    await expect(edit).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
    await expect(main.getByRole('status')).toHaveText(`Saved ${MADE_NAME}`)
    const editedDetails = [
      {
        kind: 'checklist',
        label: MADE_CHECKLIST_LABEL,
        items: [MADE_ITEMS[0], EDITED_ITEM].map((text) => ({ text, done: false })),
      },
      { kind: 'note', text: EDITED_NOTE },
    ]
    await expect
      .poll(() => templatesOf(me()), { timeout: SETTLE_TIMEOUT_MS })
      .toMatchObject([
        {
          name: MADE_NAME,
          title: EDITED_TITLE,
          durationMinutes: EDITED_LENGTH,
          color: EDITED_COLOR,
          details: editedDetails,
        },
      ])
    expect((await templatesOf(me()))[0]?.details).toHaveLength(editedDetails.length)

    // A reload reads the stored row back into the list and the dialog.
    await page.reload()
    await expect(main.getByText(`${EDITED_TITLE} · ${EDITED_LENGTH} min`)).toBeVisible()
    await settle(page)
    const reopened = await openTemplateDialog(
      page,
      main.getByRole('button', { name: `Edit ${MADE_NAME}` }),
      'Edit template',
    )
    await expect(reopened.getByRole('textbox', { name: 'Title', exact: true })).toHaveValue(
      EDITED_TITLE,
    )
    await expect(reopened.getByLabel('Length in minutes')).toHaveValue(String(EDITED_LENGTH))
    await expect(reopened.getByRole('button', { name: `Color: ${EDITED_COLOR}` })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(
      reopened.getByRole('textbox', { name: 'Checklist 1 item 2', exact: true }),
    ).toHaveValue(EDITED_ITEM)
    await expect(reopened.getByRole('textbox', { name: 'Note 1 text' })).toHaveValue(EDITED_NOTE)
    await page.keyboard.press('Escape')
    await expect(reopened).toBeHidden()
  })

  test('Settings links to the Templates page in place of the old list', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.goto('/settings#templates')
    const section = page.getByRole('region', { name: 'My templates' })
    const link = section.getByRole('link', { name: 'Templates' })
    await expect(link).toHaveAttribute('href', '/templates')
    await expect(section.getByRole('button', { name: /^Rename / })).toHaveCount(0)
    await settle(page)
    await expect(async () => {
      if (!page.url().endsWith('/templates')) await link.click({ timeout: 2_000 })
      await expect(page).toHaveURL(/\/templates$/, { timeout: 2_000 })
    }).toPass()
    await expect(page.getByRole('heading', { level: 1, name: 'Templates' })).toBeVisible()
  })
})

test.describe('gear a template needs, at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('is set in the dialog, and marks the row and the menu item with what is missing', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
    await seedSourceEvent()
    await seedGear(me(), [{ name: OWNED_GEAR }])
    await seedTemplates(me(), [
      {
        name: TEMPLATE_NAME,
        title: SOURCE_TITLE,
        durationMinutes: SOURCE_LENGTH_MINUTES,
        allDay: false,
        color: 'green',
        details: [],
      },
      {
        name: UNBROKEN_NAME,
        title: SOURCE_TITLE,
        durationMinutes: SOURCE_LENGTH_MINUTES,
        allDay: false,
        color: 'green',
        details: [],
        needs: [MISSING_GEAR],
      },
      {
        name: UNBROKEN_PLAIN_NAME,
        title: SOURCE_TITLE,
        durationMinutes: SOURCE_LENGTH_MINUTES,
        allDay: false,
        color: 'green',
        details: [],
      },
    ])
    const main = await openTemplatesPage(page)
    await expect(main.getByText(GEAR_MARKER, { exact: true })).toHaveCount(1)

    const editButton = main.getByRole('button', { name: `Edit ${TEMPLATE_NAME}` })
    const dialog = await openTemplateDialog(page, editButton, 'Edit template')
    const owned = dialog.getByRole('button', { name: OWNED_GEAR })
    await owned.click()
    await expect(owned).toHaveAttribute('aria-pressed', 'true')
    const typed = dialog.getByRole('textbox', { name: 'Gear needed' })
    await typed.fill(MISSING_GEAR)
    // A held Enter: the second press is the key's repeat, which must not save the dialog.
    await page.keyboard.down('Enter')
    await expect(typed).toHaveValue('')
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await expect(dialog.getByRole('status')).toHaveText(`Added ${MISSING_GEAR}`)
    const added = dialog.getByRole('button', { name: MISSING_GEAR })
    await expect(added).toHaveAttribute('aria-pressed', 'true')
    for (const control of [added, owned, typed, dialog.getByRole('button', { name: 'Add gear' })]) {
      await expectTapTarget(control)
    }
    await expectNoAxeViolations(page)
    await dialog.getByRole('button', { name: 'Save template' }).click()
    await expect(dialog).toBeHidden()

    await expect(main.getByText(GEAR_MARKER, { exact: true })).toHaveCount(2)
    await expect
      .poll(async () => (await templatesOf(me())).find(({ name }) => name === TEMPLATE_NAME)?.needs)
      .toEqual([OWNED_GEAR, MISSING_GEAR])
    await page.reload()
    await expect(main.getByText(GEAR_MARKER, { exact: true })).toHaveCount(2)

    await openSourceDay(page)
    const menu = await openTemplateMenu(page, await openEditDialog(page))
    const item = menu.getByRole('menuitem', { name: `${TEMPLATE_NAME} ${GEAR_MARKER}` })
    await expect(item).toBeVisible()
    await expect(item).toBeEnabled()
    // A long name with no break in it wraps inside the item, marked or not.
    for (const name of [`${UNBROKEN_NAME} ${GEAR_MARKER}`, UNBROKEN_PLAIN_NAME]) {
      const long = menu.getByRole('menuitem', { name, exact: true })
      await expect(long).toBeVisible()
      const overflow = await long.evaluate((element) =>
        Math.max(
          ...[element, ...element.querySelectorAll('*')].map(
            (node) => node.scrollWidth - node.clientWidth,
          ),
        ),
      )
      expect(overflow).toBeLessThanOrEqual(0)
    }
  })
})

for (const viewport of [PHONE_VIEWPORT, DESKTOP_VIEWPORT]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`the edit dialog with the template menu open, and the Templates page, have no WCAG AA axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
        await seedSourceEvent()
        // One item listed, another needed: both screens show the marker in the sweep.
        await seedGear(me(), [{ name: OWNED_GEAR }])
        await seedTemplates(me(), [
          {
            name: TEMPLATE_NAME,
            title: SOURCE_TITLE,
            durationMinutes: SOURCE_LENGTH_MINUTES,
            allDay: false,
            color: 'green',
            details: SOURCE_DETAILS,
            needs: [MISSING_GEAR],
          },
        ])
        await setTheme(page, theme)
        await openSourceDay(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

        // Save as template open, then the menu over it: both controls in one sweep.
        const edit = await openEditDialog(page)
        await edit.getByRole('button', { name: 'Save as template' }).click()
        await expect(edit.getByRole('textbox', { name: 'Template name' })).toBeVisible()
        const menu = await openTemplateMenu(page, edit)
        await expect(menu.getByRole('menuitem', { name: TEMPLATE_NAME })).toBeVisible()
        await expectNoAxeViolations(page)

        const section = await openTemplatesPage(page)
        await expect(section.getByRole('button', { name: `Rename ${TEMPLATE_NAME}` })).toBeVisible()
        await expectNoAxeViolations(page)
        // The rename field too, since it replaces the row.
        await section.getByRole('button', { name: `Rename ${TEMPLATE_NAME}` }).click()
        await expect(section.getByRole('textbox', { name: 'Template name' })).toBeFocused()
        await expectNoAxeViolations(page)
      })
    }
  })
}

for (const viewport of [PHONE_VIEWPORT, DESKTOP_VIEWPORT]) {
  test.describe(`Browse templates at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('is reached from an empty Templates page, searched, previewed, and saves a copy', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
      const main = await openTemplatesPage(page)
      await expect(main.getByText(EMPTY_HINT)).toBeVisible()
      const browse = main.getByRole('link', { name: 'Browse templates' })
      await expectTapTarget(browse)
      await expectTapTarget(main.getByRole('button', { name: 'New template' }))
      await browse.click()
      await expect(page).toHaveURL('/templates/browse')
      await expect(main.getByRole('heading', { level: 1, name: 'Browse templates' })).toBeVisible()
      await settle(page)
      // The sidebar keeps Templates lit on its child page.
      if (viewport === DESKTOP_VIEWPORT) {
        await expect(
          page.locator(SIDEBAR).getByRole('link', { name: 'Templates' }),
        ).toHaveAttribute('aria-current', 'page')
      }

      const search = main.getByRole('searchbox', { name: 'Search templates' })
      await expectTapTarget(search)
      // Retried: a fill before hydration filters nothing.
      await expect(async () => {
        await search.fill('')
        await search.fill('goblet')
        await expect(main.getByRole('listitem')).toHaveCount(1, { timeout: 2_000 })
      }).toPass()
      await expect(main.getByText(OFFICIAL_NAME, { exact: true })).toBeVisible()
      await search.fill('nothing like this')
      await expect(main.getByRole('status').filter({ hasText: 'No templates found' })).toBeVisible()
      await search.fill('')

      const preview = await openPreview(page)
      await expect(preview.getByText(`${OFFICIAL_TITLE} · ${OFFICIAL_LENGTH} min`)).toBeVisible()
      await expect(
        preview.getByRole('list', { name: OFFICIAL_CHECKLIST }).getByText(OFFICIAL_ITEM),
      ).toBeVisible()
      await expectTapTarget(preview.getByRole('link', { name: 'Use' }))
      const save = preview.getByRole('button', { name: 'Save to my templates' })
      await expectTapTarget(save)
      await save.click()
      await expect(preview.getByRole('status')).toHaveText('Saved to your templates.')
      const close = preview.getByRole('button', { name: 'Close' })
      await expectTapTarget(close)
      await close.click()
      await expect(main.getByRole('button', { name: `Preview ${OFFICIAL_NAME}` })).toBeFocused()

      await main.getByRole('link', { name: 'Templates', exact: true }).click()
      await expect(page).toHaveURL('/templates')
      await expect(main.getByRole('button', { name: `Edit ${OFFICIAL_NAME}` })).toBeVisible()
      const saved = await templatesOf(me())
      expect(saved.map((row) => row.name)).toEqual([OFFICIAL_NAME])
    })

    test('Use opens the filled-in form once, writes nothing, and closing it focuses Add', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
      await openBrowsePage(page)
      const form = page.getByRole('dialog', { name: 'New event' })
      const add = page.getByRole('button', { name: 'Add', exact: true })
      const use = async (): Promise<void> => {
        await (await openPreview(page)).getByRole('link', { name: 'Use' }).click()
        await expect(form).toBeVisible()
        await expect(page).toHaveURL('/calendar')
      }

      await use()
      // Whatever the page still loads or refreshes, the form stays open and filled.
      await settle(page)
      await expect(form.getByRole('textbox', { name: 'Title' })).toHaveValue(OFFICIAL_TITLE)
      await expect(form.getByRole('textbox', { name: 'Checklist 1 label' })).toHaveValue(
        OFFICIAL_CHECKLIST,
      )
      await page.keyboard.press('Escape')
      await expect(form).toBeHidden()
      await expect(add).toBeFocused()
      // The form's own history entries go a moment after it (src/lib/back-guard.ts).
      await backGuardGone(page)

      await page.reload()
      await settle(page)
      await expect(add).toBeVisible()
      await expect(form).toBeHidden()

      // Back to Browse, use it again, then Back and Forward: Forward finds no param.
      await page.goBack()
      await expect(page).toHaveURL('/templates/browse')
      await settle(page)
      await use()
      await form.getByRole('button', { name: 'Cancel' }).click()
      await expect(add).toBeFocused()
      // The form's own history entries go a moment after it (src/lib/back-guard.ts).
      await backGuardGone(page)
      await page.goBack()
      await expect(page).toHaveURL('/templates/browse')
      await page.goForward()
      await expect(page).toHaveURL('/calendar')
      await settle(page)
      await expect(add).toBeVisible()
      await expect(form).toBeHidden()
      expect(await eventsWithDetailsOf(me())).toEqual([])
    })

    test('a saved Use keeps the other params, makes the event and focuses Add', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS * 2)
      await page.goto(`${OFFICIAL_USE_PATH}&view=day`)
      const form = page.getByRole('dialog', { name: 'New event' })
      await expect(form).toBeVisible()
      await expect(page).toHaveURL('/calendar?view=day')
      await settle(page)
      await form.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(form).toBeHidden()
      await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeFocused()
      await expect
        .poll(async () => (await eventsWithDetailsOf(me())).map((event) => event.title))
        .toEqual([OFFICIAL_TITLE])
      const [event] = await eventsWithDetailsOf(me())
      expect(Number(event?.endAt) - Number(event?.startAt)).toBe(OFFICIAL_LENGTH * MINUTE_MS)
    })

    test('marks missing gear only for a person who lists gear', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const main = await openBrowsePage(page)
      await expect(main.getByText(OFFICIAL_NAME, { exact: true })).toBeVisible()
      await expect(main.getByText(/^Needs:/)).toHaveCount(0)
      await seedGear(me(), [{ name: OWNED_GEAR }])
      await page.reload()
      await expect(main.getByText(/^Needs:/)).toHaveCount(2)
      await settle(page)
      await expect((await openPreview(page)).getByText(OFFICIAL_MARKER)).toBeVisible()
    })

    for (const theme of THEMES) {
      test(`the list, the preview and the empty search have no WCAG AA axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await seedGear(me(), [{ name: OWNED_GEAR }])
        await setTheme(page, theme)
        const main = await openBrowsePage(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expectNoAxeViolations(page)
        await openPreview(page)
        await expectNoAxeViolations(page)
        await page.keyboard.press('Escape')
        await main.getByRole('searchbox').fill('nothing like this')
        await expect(main.getByText('No templates found')).toBeVisible()
        await expectNoAxeViolations(page)
      })
    }
  })
}
