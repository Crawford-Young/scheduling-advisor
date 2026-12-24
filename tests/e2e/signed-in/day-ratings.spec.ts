import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { expandAnswers } from '../support/day-answers'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  dayNoteOf,
  dayRatingsOf,
  deleteSession,
  deleteUser,
  REFLECTION_EVENT_TITLES,
  seedDayRating,
  seedReflectionUser,
  setBirthYearOf,
  setSignedUpAt,
  type ReflectionUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { recordServerActions } from '../support/server-actions'
import { settle } from '../support/settle'

// cybond-specs#34 against the real database: rate a day on /check-in and on
// the calendar's evening card, see it coloured in /check-in's year heatmap, set and
// clear the birth year behind the life-in-weeks grid, and axe both views. Each
// test signs in as its OWN fresh user (seedReflectionUser: three events today,
// UTC, the reading block untracked), so no shared row changes and the evening
// card is not pre-dismissed.
const test = base.extend<{ readonly rater: ReflectionUser }>({
  timezoneId: E2E_TIMEZONE,
  rater: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedReflectionUser()
      // Signed up before the heatmap's first day, so every earlier day is theirs.
      await setSignedUpAt(user.id, new Date(Date.now() - SIGNED_UP_DAYS_AGO * DAY_MS))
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
const PHONE_SCALE = 2
const WIDTHS = [
  ['375', PHONE],
  ['1280', DESKTOP],
] as const
const THEMES = ['light', 'dark'] as const
const EVENING_HOUR_UTC = 19
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// WCAG 1.4.11: a mark that carries meaning needs 3:1 against what it sits on.
const NON_TEXT_CONTRAST = 3
const BIRTH_YEAR = 1990
const RATING_LABEL = 'How was today?'
const CARD_NAME = 'Check in on today'
const SHEET_LABEL = 'How was this day?'
const CATCH_UP_NAME = 'Catch up on yesterday'
const NOTE_LABEL = 'Note for this day (optional)'
const TODAY_NOTE_LABEL = 'Note for today (optional)'
const READ_ONLY_TEXT = 'This day can no longer be edited.'
const DAY_MS = 24 * 60 * 60 * 1000
const SIGNED_UP_DAYS_AGO = 400
// RATING_EDIT_DAYS_BACK: day 30 back can still be rated, day 31 is view-only.
const LAST_EDITABLE_DAYS_BACK = 30
const MISSED_DAYS_BACK = 3
// Well past the edit window: a rated day here opens read-only.
const READ_ONLY_DAYS_BACK = 60
const EARLIER_LABEL = 'Rate or change an earlier day'
// Yesterday is the catch-up card's while unrated, so the list starts the day before.
const LISTED_DAYS = LAST_EDITABLE_DAYS_BACK - 1
// WCAG 2.5.8 and the app's own touch target: 44 px.
const TOUCH_TARGET_PX = 44
// A landed section starts in the top quarter of the screen.
const SUBPIXEL_EPSILON_PX = 1
const LANDED_WITHIN_SCREEN_PART = 4
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR

type Theme = (typeof THEMES)[number]

/** The seeded day: the date the server reads "today" as (the dev server runs in UTC). */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** The long name the list and sheet give a date, "Tuesday, December 1, 2026". */
function dayName(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** The local (UTC) date `days` before today. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10)
}

/** One heatmap square by its date. */
function dayCell(page: Page, date: string): Locator {
  return yearGrid(page).locator(`[data-cell][data-date="${date}"]`)
}

/** The "Rate or change an earlier day" list, the touch-sized way to open any editable day. */
function earlierDays(page: Page): Locator {
  return yourDays(page).getByRole('region', { name: EARLIER_LABEL })
}

function sheet(page: Page): Locator {
  return page.getByRole('dialog')
}

/** Taps a square until its sheet opens: a tap before hydration does nothing. */
async function openSheet(page: Page, date: string): Promise<void> {
  await expect(async () => {
    await dayCell(page, date).click()
    await expect(sheet(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await settle(page)
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` })
}

function rate(scope: Locator, rating: number): Locator {
  return scope
    .getByRole('radiogroup', { name: RATING_LABEL })
    .getByRole('radio', { name: `Rate today ${rating} of 5` })
}

/** The day check-in on /check-in (#804), its region named by its "Today · <day>" heading. */
function checkIn(page: Page): Locator {
  return page.getByRole('region', { name: /^Today · / })
}

function yourDays(page: Page): Locator {
  return page.getByRole('region', { name: 'Your days' })
}

function yearGrid(page: Page): Locator {
  return yourDays(page).getByRole('grid', { name: 'Your year of days' })
}

function lifeGrid(page: Page): Locator {
  return yourDays(page).getByRole('grid', { name: 'Your life in weeks' })
}

/** The heatmap's last day: today, the grid's one tab stop until a cell is focused. */
function todayCell(page: Page): Locator {
  return yearGrid(page).locator('[data-cell][tabindex="0"]')
}

function card(page: Page): Locator {
  return page.getByRole('region', { name: CARD_NAME })
}

/** The note field a card shows beside today's rating, saved or only picked. */
function todayNote(scope: Locator): Locator {
  return scope.getByRole('textbox', { name: TODAY_NOTE_LABEL })
}

async function expectFitsWidth(page: Page, box: Locator, width: number): Promise<void> {
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
  const bounds = (await box.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

async function pinTheme(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
}

/** /check-in, once its "Your days" heatmap (under the Today card) is drawn. */
async function openYourDays(page: Page, theme: Theme = 'dark'): Promise<void> {
  await openCheckIn(page, theme)
  await expect(yearGrid(page)).toBeVisible()
  await settle(page)
}

/** The day check-in's own page (#804). */
async function openCheckIn(page: Page, theme: Theme = 'dark'): Promise<void> {
  await pinTheme(page, theme)
  await page.goto('/check-in')
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(checkIn(page).getByRole('heading', { level: 2, name: /^Today · / })).toBeVisible()
  await settle(page)
}

/** Pins the browser clock to 19:00 today and opens today's Day view, card showing. */
async function openCalendar(page: Page, theme: Theme = 'dark'): Promise<void> {
  await pinTheme(page, theme)
  await page.clock.setFixedTime(new Date(`${today()}T${EVENING_HOUR_UTC}:00:00Z`))
  await page.goto(`/calendar?view=day&date=${today()}`)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(card(page)).toBeVisible()
  await settle(page)
}

/** Taps a rating until it sticks: a tap before hydration does nothing. */
async function tapRating(scope: Locator, rating: number): Promise<void> {
  const radio = rate(scope, rating)
  await expect(async () => {
    await radio.click()
    await expect(radio).toHaveAttribute('aria-checked', 'true', {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass()
}

async function saveCheckIn(page: Page): Promise<void> {
  await checkIn(page).getByRole('button', { name: 'Save check-in' }).click()
  await expect(checkIn(page).getByText('Saved.', { exact: true })).toBeVisible()
  // The card's error line is `empty:hidden`, so an empty one is out of the
  // accessibility tree: query the element itself, not the role.
  await expect(checkIn(page).locator('[role="alert"]')).toBeEmpty()
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

/**
 * The colours a cell paints, as rendered sRGB: its fill and its border each
 * composited over the first opaque background behind it, that background, and
 * `rgb(var(--<token>))` for comparison. A canvas does the compositing, so any
 * CSS colour syntax (color-mix, oklab, alpha) resolves the way the screen does.
 */
async function paintedColours(
  cell: Locator,
  token: string,
): Promise<{
  readonly fill: readonly number[]
  readonly border: readonly number[]
  readonly behind: readonly number[]
  readonly token: readonly number[]
  readonly contrast: { readonly fill: number; readonly border: number }
}> {
  return cell.evaluate((el, name) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    function paint(...layers: string[]): number[] {
      ctx.clearRect(0, 0, 1, 1)
      for (const layer of layers) {
        ctx.fillStyle = layer
        ctx.fillRect(0, 0, 1, 1)
      }
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
    }
    let back: Element | null = el.parentElement
    let behind = 'rgb(255, 255, 255)'
    while (back !== null) {
      const colour = getComputedStyle(back).backgroundColor
      if (paint('rgb(0, 0, 0)', colour).join() === paint('rgb(255, 255, 255)', colour).join()) {
        behind = colour
        break
      }
      back = back.parentElement
    }
    const style = getComputedStyle(el)
    const probe = document.createElement('div')
    probe.style.backgroundColor = `rgb(var(--${name}))`
    document.body.append(probe)
    const tokenColour = getComputedStyle(probe).backgroundColor
    probe.remove()

    function luminance(rgb: number[]): number {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    function ratio(a: number[], b: number[]): number {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (hi! + 0.05) / (lo! + 0.05)
    }
    const under = paint(behind)
    const fill = paint(behind, style.backgroundColor)
    const border = paint(behind, style.borderTopColor)
    return {
      fill,
      border,
      behind: under,
      token: paint(behind, tokenColour),
      contrast: { fill: ratio(fill, under), border: ratio(border, under) },
    }
  }, token)
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test.describe('rating today on /check-in', () => {
  test.use({ viewport: DESKTOP })

  test('rates today on the Today card, saves it, and edits it the same day', async ({
    page,
    rater,
  }) => {
    await openCheckIn(page)
    // #798: the Today card lists tracked events only.
    await expandAnswers(page)
    await expect(
      checkIn(page).getByText(REFLECTION_EVENT_TITLES.walk, { exact: true }),
    ).toBeVisible()
    await expect(
      checkIn(page).getByText(REFLECTION_EVENT_TITLES.read, { exact: true }),
    ).toHaveCount(0)
    await tapRating(checkIn(page), 4)
    await saveCheckIn(page)
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 4 }])

    await page.reload()
    await expect(rate(checkIn(page), 4)).toHaveAttribute('aria-checked', 'true')

    await tapRating(checkIn(page), 2)
    await expect(rate(checkIn(page), 4)).toHaveAttribute('aria-checked', 'false')
    await saveCheckIn(page)
    // The same day's row is updated, never a second one.
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 2 }])
  })

  for (const theme of THEMES) {
    test(`colours today's heatmap cell with its rating token, ${theme} theme`, async ({ page }) => {
      await openYourDays(page, theme)
      await expect(todayCell(page)).not.toHaveAttribute('data-rating')
      await tapRating(checkIn(page), 4)
      await saveCheckIn(page)
      // The save revalidates /check-in: the heatmap under the card shows the rating.
      await expect(todayCell(page)).toHaveAttribute('data-rating', '4')
      const colours = await paintedColours(todayCell(page), 'rating-4')
      expect(colours.fill).toEqual(colours.token)
    })
  }

  // WCAG 1.4.11: an unrated day and a week still ahead are told apart from the
  // page by their grey fill and their outline alone.
  for (const theme of THEMES) {
    test(`the not-rated fill and the ahead outline reach 3:1, ${theme} theme`, async ({
      page,
      rater,
    }) => {
      await setBirthYearOf(rater.id, BIRTH_YEAR)
      await openYourDays(page, theme)
      const notRated = yearGrid(page).locator('[data-cell]:not([data-rating])').first()
      expect((await paintedColours(notRated, 'muted-foreground')).contrast.fill).toBeGreaterThan(
        NON_TEXT_CONTRAST,
      )
      await yourDays(page).getByRole('tab', { name: 'Life in weeks' }).click()
      await expect(lifeGrid(page)).toBeVisible()
      const ahead = lifeGrid(page).locator('[data-cell]').last()
      expect((await paintedColours(ahead, 'muted-foreground')).contrast.border).toBeGreaterThan(
        NON_TEXT_CONTRAST,
      )
    })
  }
})

test.describe('catching up on earlier days', () => {
  test.use({ viewport: DESKTOP })

  test('an older unrated day is missed grey; its sheet rates it and the heatmap follows', async ({
    page,
    rater,
  }) => {
    const missed = daysAgo(MISSED_DAYS_BACK)
    await openYourDays(page)
    await expect(dayCell(page, missed)).toHaveAttribute('data-state', 'missed')
    expect((await paintedColours(dayCell(page, missed), 'rating-none')).fill).toEqual(
      (await paintedColours(dayCell(page, missed), 'rating-none')).token,
    )
    // Still open, today is an outline, not the missed grey.
    await expect(dayCell(page, today())).toHaveAttribute('data-state', 'open')

    await openSheet(page, missed)
    const group = sheet(page).getByRole('radiogroup', { name: SHEET_LABEL })
    await group.getByRole('radio', { name: 'Rate this day 2 of 5' }).click()
    await expect(sheet(page).getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: missed, rating: 2 }])
    await sheet(page).getByRole('button', { name: 'Done' }).click()
    await expect(sheet(page)).toHaveCount(0)
    // Checked once the sheet is shut: the modal hides the page from role queries.
    await expect(dayCell(page, missed)).toHaveAttribute('data-rating', '2')
    await expect(dayCell(page, missed)).toBeFocused()
  })

  test('the earlier-days list opens a missed day, rates it, keeps the row with its new rating and returns focus to it', async ({
    page,
    rater,
  }) => {
    const missed = daysAgo(MISSED_DAYS_BACK)
    await openYourDays(page)
    const rows = earlierDays(page).getByRole('button')
    // Every day from the one before yesterday back to day 30; today and the
    // unrated yesterday have their own cards.
    await expect(rows).toHaveCount(LISTED_DAYS)
    await expect(rows.first()).toContainText(/missed$/)
    const row = earlierDays(page).getByRole('button', { name: new RegExp(`^${dayName(missed)}`) })
    await expect(async () => {
      await row.click()
      await expect(sheet(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }).toPass()
    await settle(page)
    await sheet(page)
      .getByRole('radiogroup', { name: SHEET_LABEL })
      .getByRole('radio', { name: 'Rate this day 5 of 5' })
      .click()
    await expect(sheet(page).getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: missed, rating: 5 }])
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await expect(dayCell(page, missed)).toHaveAttribute('data-rating', '5')
    // The row stays, now showing its rating, and holds focus: a refresh must
    // not leave it on <body>.
    await expect(rows).toHaveCount(LISTED_DAYS)
    await expect(row).toContainText('5 of 5, Great')
    await expect(row).toBeFocused()
  })

  test('a rated day is a list row that reopens its sheet to change the rating', async ({
    page,
    rater,
  }) => {
    const rated = daysAgo(MISSED_DAYS_BACK)
    await seedDayRating(rater.id, rated, 2)
    await openYourDays(page)
    const row = earlierDays(page).getByRole('button', { name: new RegExp(`^${dayName(rated)}`) })
    await expect(row).toContainText('2 of 5, Hard')
    await expect(async () => {
      await row.click()
      await expect(sheet(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }).toPass()
    await settle(page)
    await sheet(page)
      .getByRole('radiogroup', { name: SHEET_LABEL })
      .getByRole('radio', { name: 'Rate this day 4 of 5' })
      .click()
    await expect(sheet(page).getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: rated, rating: 4 }])
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await expect(row).toContainText('4 of 5, Good')
    await expect(row).toBeFocused()
  })

  test('day 30 back opens the sheet; an unrated day 31 back is view-only, a rated older day opens to be read', async ({
    page,
    rater,
  }) => {
    const tooOld = daysAgo(LAST_EDITABLE_DAYS_BACK + 1)
    const oldRated = daysAgo(LAST_EDITABLE_DAYS_BACK + 2)
    await seedDayRating(rater.id, oldRated, 4)
    await openYourDays(page)
    // Today is rated on its own card only, so its square never opens a sheet.
    await expect(dayCell(page, today())).not.toHaveAttribute('aria-haspopup')
    await expect(dayCell(page, daysAgo(LAST_EDITABLE_DAYS_BACK))).toHaveAttribute(
      'aria-haspopup',
      'dialog',
    )
    await openSheet(page, daysAgo(LAST_EDITABLE_DAYS_BACK))
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)

    // Nothing to rate and nothing to read: the square opens no sheet.
    await expect(dayCell(page, tooOld)).not.toHaveAttribute('data-rating')
    await expect(dayCell(page, tooOld)).not.toHaveAttribute('aria-haspopup')
    await dayCell(page, tooOld).click()
    await page.keyboard.press('Enter')
    await expect(sheet(page)).toHaveCount(0)

    // A rating to read: the square opens the sheet, with nothing in it that edits.
    await expect(dayCell(page, oldRated)).toHaveAttribute('data-rating', '4')
    await expect(dayCell(page, oldRated)).toHaveAttribute('aria-haspopup', 'dialog')
    await openSheet(page, oldRated)
    await expect(sheet(page).getByText(READ_ONLY_TEXT, { exact: true })).toBeVisible()
    await expect(sheet(page).getByRole('radio')).toHaveCount(0)
  })

  test('prompts ask about today and yesterday only', async ({ page, rater }) => {
    await openYourDays(page)
    const prompts = page.getByRole('region', { name: /^Catch up/ })
    await expect(prompts).toHaveCount(1)
    await expect(prompts).toHaveAccessibleName(CATCH_UP_NAME)
    const three = prompts.getByRole('radio', { name: 'Rate yesterday 3 of 5' })
    await expect(async () => {
      await three.click()
      await expect(three).toHaveAttribute('aria-checked', 'true', {
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
    await expect(prompts.getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: daysAgo(1), rating: 3 }])
    // Rated, yesterday is no longer asked about on the next visit; nothing older ever is.
    await page.reload()
    await expect(yearGrid(page)).toBeVisible()
    await expect(page.getByRole('region', { name: /^Catch up/ })).toHaveCount(0)
  })

  test('days before sign-up are blank, never missed', async ({ page, rater }) => {
    await setSignedUpAt(rater.id, new Date())
    await openYourDays(page)
    await expect(dayCell(page, daysAgo(MISSED_DAYS_BACK))).toHaveCount(0)
    await expect(yearGrid(page).locator('[data-cell]')).toHaveCount(1)
    await expect(page.getByRole('region', { name: CATCH_UP_NAME })).toHaveCount(0)
  })
})

test.describe('the old Your days bookmark at 375px', () => {
  test.use({ viewport: PHONE })

  // cybond-specs#55: /check-in's loading.tsx renders first and Next drops the hash
  // scroll, so without ScrollToHash the page lands on the Today card.
  test('/reflections#your-days lands on Your days at /check-in', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.goto('/reflections#your-days')
    await expect(page).toHaveURL('/check-in#your-days', { timeout: COLD_ROUTE_TIMEOUT_MS })
    await expect(yourDays(page)).toBeInViewport()
    // In view is not enough on its own: the section's top must have come up the screen.
    await expect
      .poll(async () => (await yourDays(page).boundingBox())?.y)
      .toBeLessThan(PHONE.height / LANDED_WITHIN_SCREEN_PART)
    // ...and not gone past it: the section's top is still at or below main's top.
    const main = await page.locator('main').boundingBox()
    const top = (await yourDays(page).boundingBox())?.y ?? Number.NaN
    expect(top).toBeGreaterThanOrEqual(main!.y - SUBPIXEL_EPSILON_PX)
  })
})

// The private day note (migration 0039) against the real column, at 375px.
test.describe('the day note at 375px', () => {
  test.use({ viewport: PHONE, deviceScaleFactor: PHONE_SCALE })

  function noteField(page: Page): Locator {
    return sheet(page).getByRole('textbox', { name: NOTE_LABEL })
  }

  async function saveNote(page: Page): Promise<void> {
    await sheet(page).getByRole('button', { name: 'Save note' }).click()
    await expect(sheet(page).getByText('Note saved.', { exact: true })).toBeVisible()
  }

  test('a tapped day takes a note, keeps it across a reload and a new rating, and clears it', async ({
    page,
    rater,
  }) => {
    const day = daysAgo(MISSED_DAYS_BACK)
    const NOTE = 'Slept badly, then a long walk fixed the afternoon.'
    await openYourDays(page)
    await openSheet(page, day)
    // No rating yet, so no note field: the note lives beside a rating.
    await expect(sheet(page).getByRole('textbox')).toHaveCount(0)
    await sheet(page).getByRole('radio', { name: 'Rate this day 3 of 5' }).click()
    await expect(sheet(page).getByText('Rating saved.', { exact: true })).toBeVisible()

    await noteField(page).fill(`  ${NOTE}  `)
    await saveNote(page)
    await expect.poll(() => dayNoteOf(rater.id, day)).toBe(NOTE)
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
    const box = (await sheet(page).boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width)
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await shoot(page, 'day-note-sheet-375-dark')

    // Read back from the server after a reload.
    await page.reload()
    await expect(yearGrid(page)).toBeVisible()
    await settle(page)
    await openSheet(page, day)
    await expect(noteField(page)).toHaveValue(NOTE)

    // A new rating leaves the saved note alone.
    await sheet(page).getByRole('radio', { name: 'Rate this day 5 of 5' }).click()
    await expect(sheet(page).getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: day, rating: 5 }])
    expect(await dayNoteOf(rater.id, day)).toBe(NOTE)
    await expect(noteField(page)).toHaveValue(NOTE)

    // Saving the emptied field clears the note and keeps the rating.
    await noteField(page).fill('')
    await saveNote(page)
    await expect.poll(() => dayNoteOf(rater.id, day)).toBeNull()
    expect(await dayRatingsOf(rater.id)).toEqual([{ date: day, rating: 5 }])
  })

  test('a saved note shows in its day’s sheet in the light theme; clearing the rating removes it', async ({
    page,
    rater,
  }) => {
    const day = daysAgo(MISSED_DAYS_BACK)
    await seedDayRating(rater.id, day, 4, 'A quiet day.')
    await openYourDays(page, 'light')
    await openSheet(page, day)
    await expect(noteField(page)).toHaveValue('A quiet day.')
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await shoot(page, 'day-note-sheet-375-light')
    await sheet(page).getByRole('button', { name: 'Clear rating' }).click()
    await expect(sheet(page).getByText('Rating cleared.', { exact: true })).toBeVisible()
    await expect(sheet(page).getByRole('textbox')).toHaveCount(0)
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([])
  })

  test('the Today card saves a first note with its rating in one press and keeps it across a reload', async ({
    page,
    rater,
  }) => {
    const FIRST = 'Good morning run.'
    const NOTE = 'Good morning run, slow afternoon.'
    const EDITED = 'Good morning run, slow afternoon, early night.'
    await openCheckIn(page)
    // Nothing rated: no field.
    await expect(todayNote(checkIn(page))).toHaveCount(0)
    await tapRating(checkIn(page), 4)
    // Picked but not saved: the field is there, "Save note" is not (it would
    // write a rating nobody saved), and nothing is stored yet.
    await expect(todayNote(checkIn(page))).toBeVisible()
    await expect(checkIn(page).getByRole('button', { name: 'Save note' })).toHaveCount(0)
    expect(await dayRatingsOf(rater.id)).toEqual([])

    // One press of "Save check-in" stores the rating and the note, in one write.
    await todayNote(checkIn(page)).fill(FIRST)
    const writes = recordServerActions(page)
    await saveCheckIn(page)
    await expect.poll(() => dayNoteOf(rater.id, today())).toBe(FIRST)
    expect(await dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 4 }])
    // The card read "Saved." (`saveCheckIn`) and the row is stored: every write
    // the press made has been sent, so this is the count, not a moment in it.
    expect(writes).toHaveLength(1)

    await todayNote(checkIn(page)).fill(NOTE)
    await checkIn(page).getByRole('button', { name: 'Save note' }).click()
    await expect(checkIn(page).getByText('Note saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayNoteOf(rater.id, today())).toBe(NOTE)
    expect(await dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 4 }])
    await expectFitsWidth(page, checkIn(page), PHONE.width)

    // The card's own save takes typed note text too, with the rating unchanged.
    await todayNote(checkIn(page)).fill(EDITED)
    await expect(checkIn(page).getByText('Not saved yet.', { exact: true })).toBeVisible()
    await saveCheckIn(page)
    await expect.poll(() => dayNoteOf(rater.id, today())).toBe(EDITED)
    expect(await dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 4 }])

    await page.reload()
    await expect(todayNote(checkIn(page))).toHaveValue(EDITED)
    await expect(rate(checkIn(page), 4)).toHaveAttribute('aria-checked', 'true')
  })

  test('the evening card takes a note once today is rated and keeps it across a reload', async ({
    page,
    rater,
  }) => {
    const NOTE = 'Long day, glad it is over.'
    await openCalendar(page)
    await expect(card(page).getByRole('textbox')).toHaveCount(0)
    await tapRating(card(page), 3)
    await expect(card(page).getByText('Rating saved.', { exact: true })).toBeVisible()

    await todayNote(card(page)).fill(NOTE)
    await card(page).getByRole('button', { name: 'Save note' }).click()
    await expect(card(page).getByText('Note saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayNoteOf(rater.id, today())).toBe(NOTE)
    await expectFitsWidth(page, card(page), PHONE.width)

    await page.reload()
    await expect(card(page)).toBeVisible()
    await expect(todayNote(card(page))).toHaveValue(NOTE)
  })

  test('a rated day past the edit window opens read-only with its rating and note; one without a note says so', async ({
    page,
    rater,
  }) => {
    const withNote = daysAgo(READ_ONLY_DAYS_BACK)
    const withoutNote = daysAgo(READ_ONLY_DAYS_BACK + 1)
    // Two lines and a tag: the note is shown as the text it is.
    const NOTE = 'First long run in months.\n<b>Legs</b> held up.'
    await seedDayRating(rater.id, withNote, 4, NOTE)
    await seedDayRating(rater.id, withoutNote, 2)
    await openYourDays(page)

    await openSheet(page, withNote)
    await expect(sheet(page).getByText(READ_ONLY_TEXT, { exact: true })).toBeVisible()
    await expect(sheet(page).getByText('4 of 5, Good', { exact: true })).toBeVisible()
    const shownNote = sheet(page).getByText('First long run in months.')
    await expect(shownNote).toBeVisible()
    expect(await shownNote.evaluate((el) => el.textContent)).toBe(NOTE)
    await expect(sheet(page).locator('b')).toHaveCount(0)
    // Nothing that edits.
    await expect(sheet(page).getByRole('radio')).toHaveCount(0)
    await expect(sheet(page).getByRole('textbox')).toHaveCount(0)
    await expect(sheet(page).getByRole('button', { name: /save|clear/i })).toHaveCount(0)
    await expectFitsWidth(page, sheet(page), PHONE.width)
    // Nothing changed by looking.
    expect(await dayNoteOf(rater.id, withNote)).toBe(NOTE)

    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await openSheet(page, withoutNote)
    await expect(sheet(page).getByText('2 of 5, Hard', { exact: true })).toBeVisible()
    await expect(sheet(page).getByText('No note for this day.', { exact: true })).toBeVisible()
    await expect(sheet(page).getByText('First long run in months.')).toHaveCount(0)
    await expect(sheet(page).getByRole('textbox')).toHaveCount(0)
  })

  test('closing the sheet with an unsaved note saves it; reopening shows it', async ({
    page,
    rater,
  }) => {
    const day = daysAgo(MISSED_DAYS_BACK)
    const DRAFT = 'Typed, never pressed Save note.'
    await seedDayRating(rater.id, day, 4)
    await openYourDays(page)
    await openSheet(page, day)
    await noteField(page).fill(DRAFT)
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await expect.poll(() => dayNoteOf(rater.id, day)).toBe(DRAFT)
    expect(await dayRatingsOf(rater.id)).toEqual([{ date: day, rating: 4 }])

    await openSheet(page, day)
    await expect(noteField(page)).toHaveValue(DRAFT)
  })
})

test.describe('the evening card at 375px', () => {
  test.use({ viewport: PHONE, deviceScaleFactor: PHONE_SCALE })

  test('saves a tap at once, fits the width, and keeps it across a reload', async ({
    page,
    rater,
  }) => {
    await openCalendar(page)
    await tapRating(card(page), 5)
    await expect(card(page).getByText('Rating saved.', { exact: true })).toBeVisible()
    await expect.poll(() => dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 5 }])
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
    const cardBox = (await card(page).boundingBox())!
    expect(cardBox.x).toBeGreaterThanOrEqual(0)
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(PHONE.width)

    await page.reload()
    await expect(card(page)).toBeVisible()
    await expect(rate(card(page), 5)).toHaveAttribute('aria-checked', 'true')
  })
})

test.describe('the birth year', () => {
  test.use({ viewport: DESKTOP })

  /** Types the year until the save bar shows: typing before hydration does nothing. */
  async function enterBirthYear(page: Page, year: string): Promise<void> {
    const field = page.getByLabel('Birth year', { exact: true })
    await expect(async () => {
      await field.fill(year)
      await expect(page.getByRole('group', { name: 'Unsaved changes' })).toBeVisible({
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
  }

  async function saveSettings(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Settings saved.')).toBeVisible()
    await expect(page.getByRole('group', { name: 'Unsaved changes' })).toHaveCount(0)
  }

  test('set in Settings, it adds the weeks grid; cleared, the grid goes', async ({ page }) => {
    await openYourDays(page)
    await expect(yourDays(page).getByRole('tab')).toHaveCount(0)
    await expect(yourDays(page).getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings?from=check-in#profile',
    )

    await page.goto('/settings')
    await expect(page.getByLabel('Birth year', { exact: true })).toHaveAccessibleDescription(
      'Used only to draw your life-in-weeks view. Private; never shared with friends or Cy.',
    )
    await enterBirthYear(page, String(BIRTH_YEAR))
    await saveSettings(page)

    await openYourDays(page)
    await yourDays(page).getByRole('tab', { name: 'Life in weeks' }).click()
    await expect(lifeGrid(page)).toBeVisible()

    await page.goto('/settings')
    await expect(page.getByLabel('Birth year', { exact: true })).toHaveValue(String(BIRTH_YEAR))
    await expect(async () => {
      await page.getByRole('button', { name: 'Clear birth year' }).click()
      await expect(page.getByRole('group', { name: 'Unsaved changes' })).toBeVisible({
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
    await expect(page.getByLabel('Birth year', { exact: true })).toHaveValue('')
    await saveSettings(page)

    await openYourDays(page)
    await expect(yourDays(page).getByRole('tab')).toHaveCount(0)
    await expect(lifeGrid(page)).toHaveCount(0)
  })
})

// Browser axe (WCAG 2.1 AA, contrast included) on both views and the rated
// evening card, in both themes, at both widths.
for (const [width, viewport] of WIDTHS) {
  test.describe(`axe at ${width}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`/check-in, Year and Life in weeks, ${theme} theme`, async ({ page, rater }) => {
        await setBirthYearOf(rater.id, BIRTH_YEAR)
        await openYourDays(page, theme)
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
        await yourDays(page).getByRole('tab', { name: 'Life in weeks' }).click()
        await expect(lifeGrid(page)).toBeVisible()
        await settle(page)
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })

      // With E2E_SCREENSHOT_DIR set, the heatmap and the open sheet are saved.
      test(`/check-in, the catch-up card and a missed day's sheet, ${theme} theme`, async ({
        page,
      }) => {
        await openYourDays(page, theme)
        await yourDays(page).scrollIntoViewIfNeeded()
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
        await shoot(page, `heatmap-${width}-${theme}`)
        await openSheet(page, daysAgo(MISSED_DAYS_BACK))
        await expect(sheet(page).getByRole('radiogroup', { name: SHEET_LABEL })).toBeVisible()
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
        const box = (await sheet(page).boundingBox())!
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
        await shoot(page, `sheet-${width}-${theme}`)
      })

      test(`the earlier-days list: 44 px rows, a missed day's sheet, ${theme} theme`, async ({
        page,
      }) => {
        await openYourDays(page, theme)
        const list = earlierDays(page)
        await list.scrollIntoViewIfNeeded()
        const rows = list.getByRole('button')
        for (const index of [0, LISTED_DAYS - 1]) {
          await rows.nth(index).scrollIntoViewIfNeeded()
          const box = (await rows.nth(index).boundingBox())!
          expect(box.height).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
          expect(box.width).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)
        }
        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
        await expect(async () => {
          await rows.first().click()
          await expect(sheet(page)).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
        }).toPass()
        await settle(page)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })

      // With E2E_SCREENSHOT_DIR set, the Today card and the read-only sheet are saved.
      test(`/check-in's note field and an old day's read-only sheet, ${theme} theme`, async ({
        page,
        rater,
      }) => {
        const old = daysAgo(READ_ONLY_DAYS_BACK)
        await seedDayRating(rater.id, today(), 4, 'A steady day.')
        await seedDayRating(rater.id, old, 3, 'Rain all day; read on the sofa.')
        await openCheckIn(page, theme)
        await expect(todayNote(checkIn(page))).toHaveValue('A steady day.')
        await expectFitsWidth(page, checkIn(page), viewport.width)
        await expectNoAxeViolations(page)
        await shoot(page, `today-note-${width}-${theme}`)
        await openYourDays(page, theme)
        await openSheet(page, old)
        await expect(sheet(page).getByText('Rain all day; read on the sofa.')).toBeVisible()
        await expectFitsWidth(page, sheet(page), viewport.width)
        await expectNoAxeViolations(page)
        await shoot(page, `read-only-sheet-${width}-${theme}`)
      })

      // With E2E_SCREENSHOT_DIR set, the card with its first note typed is saved.
      test(`the Today card with a rating picked and a first note typed, ${theme} theme`, async ({
        page,
        rater,
      }) => {
        await openCheckIn(page, theme)
        await tapRating(checkIn(page), 4)
        await todayNote(checkIn(page)).fill('Slept well, long walk at lunch.')
        await expectFitsWidth(page, checkIn(page), viewport.width)
        await expectNoAxeViolations(page)
        await checkIn(page).scrollIntoViewIfNeeded()
        await shoot(page, `today-first-note-${width}-${theme}`)
        await saveCheckIn(page)
        await expect
          .poll(() => dayNoteOf(rater.id, today()))
          .toBe('Slept well, long walk at lunch.')
        expect(await dayRatingsOf(rater.id)).toEqual([{ date: today(), rating: 4 }])
      })

      test(`the rated evening card with its note field, ${theme} theme`, async ({ page }) => {
        await openCalendar(page, theme)
        await tapRating(card(page), 4)
        await expect(card(page).getByText('Rating saved.', { exact: true })).toBeVisible()
        await expect(todayNote(card(page))).toBeVisible()
        await expectFitsWidth(page, card(page), viewport.width)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}
