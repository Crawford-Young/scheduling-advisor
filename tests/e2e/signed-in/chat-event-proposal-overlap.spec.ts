import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { fakeToolReply } from '../support/cy-stream'
import {
  SHORT_CONVERSATION_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  grantCredits,
  seedGoalsUser,
  seedShortConversation,
  seedTimedEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#9 against the real database: Cy's event proposal warns before
// approval when it overlaps a fixed event. `/api/chat` is answered here, so no
// model runs; the day lookup, its SQL and the write are the app's own. Each
// test signs in as its OWN fresh user, so no shared row changes.
interface Owner {
  readonly id: string
  readonly conversationId: string
}

const test = base.extend<{ readonly owner: Owner }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
      // An empty balance swaps the composer for a top-up card.
      await grantCredits(user.id)
      const conversationId = await seedShortConversation(user.id)
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use({ id: user.id, conversationId })
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const PHONE = { width: 375, height: 812 } as const
const DESKTOP = { width: 1280, height: 800 } as const
const WIDTHS = [
  ['375', PHONE],
  ['1280', DESKTOP],
] as const
const THEMES = ['light', 'dark'] as const
const NARROW = { width: 320, height: 720 } as const
const OPEN_ATTEMPT_MS = 1_000
const MONDAY = 1
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** 22:00 to 06:00. */
const OVERNIGHT_MS = 8 * HOUR_MS
const FIXED_TITLE = 'Warehouse shift'
const PROPOSED_TITLE = 'Lunch swim'
const WARNING = `This overlaps a fixed event: ${FIXED_TITLE}.`

/** The UTC day `offset` days from now, as YYYY-MM-DD. */
function day(offset: number): string {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10)
}

function at(date: string, time: string): Date {
  return new Date(`${date}T${time}:00Z`)
}

interface Slot {
  readonly date: string
  readonly start: string
  readonly end: string
}

/** The first Monday after today, as YYYY-MM-DD, so every session is still to come. */
function nextMonday(): string {
  const next = new Date(Date.now() + DAY_MS)
  while (next.getUTCDay() !== MONDAY) next.setTime(next.getTime() + DAY_MS)
  return next.toISOString().slice(0, 10)
}

/** The UTC day `offset` days after `date`, as YYYY-MM-DD. */
function plusDays(date: string, offset: number): string {
  return new Date(at(date, '00:00').getTime() + offset * DAY_MS).toISOString().slice(0, 10)
}

/** Around a 12:00-13:00 slot: a fixed event touching each edge, and a flexible one under it. */
async function seedHarmless(userId: string, date: string): Promise<void> {
  await seedTimedEvent(userId, 'Morning class', at(date, '09:00'), at(date, '12:00'), true)
  await seedTimedEvent(userId, 'Reading hour', at(date, '12:00'), at(date, '13:00'))
  await seedTimedEvent(userId, 'Choir practice', at(date, '13:00'), at(date, '14:00'), true)
}

const confirmButton = (page: Page): Locator =>
  page.getByRole('button', { name: `Confirm: ${PROPOSED_TITLE}` })
const denyButton = (page: Page): Locator =>
  page.getByRole('button', { name: `Deny: ${PROPOSED_TITLE}` })
const addAnyway = (page: Page): Locator => page.getByRole('button', { name: 'Add anyway' })
const status = (page: Page): Locator => page.getByTestId('fixed-warning')

/** Cy proposes "Lunch swim" at `slot`; returns the later `/api/chat` request bodies. */
async function propose(
  page: Page,
  owner: Owner,
  slot: Slot,
  theme: (typeof THEMES)[number] = 'dark',
): Promise<string[]> {
  const followUps = await fakeToolReply(page, 'proposeEvent', { title: PROPOSED_TITLE, ...slot })
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(`/chat/${owner.conversationId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(SHORT_CONVERSATION_TITLE)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  const composer = page.getByRole('textbox', { name: 'Message Cy' })
  await composer.fill('Find me a slot for a swim')
  await composer.press('Enter')
  await expect(denyButton(page)).toBeVisible()
  return followUps
}

test.describe('Cy proposes an event over a fixed one', () => {
  test.beforeEach(() => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  })

  test('warns first; "Add anyway" then Confirm adds it and leaves the fixed event alone', async ({
    page,
    owner,
  }) => {
    const date = day(1)
    const [shiftStart, shiftEnd] = [at(date, '09:00'), at(date, '17:00')]
    await seedTimedEvent(owner.id, FIXED_TITLE, shiftStart, shiftEnd, true)
    const followUps = await propose(page, owner, { date, start: '12:00', end: '13:00' })

    await expect(status(page)).toHaveText(WARNING)
    await expect(confirmButton(page)).toHaveCount(0)
    expect(await eventsOfUser(owner.id)).toHaveLength(1)

    await addAnyway(page).click()
    await expect(status(page)).toHaveText('')
    await expect(confirmButton(page)).toBeFocused()
    // Dismissing the warning wrote nothing yet.
    expect(await eventsOfUser(owner.id)).toHaveLength(1)

    await confirmButton(page).click()
    await expect(page.getByText('Added', { exact: true })).toBeVisible()
    await expect.poll(() => followUps.length).toBe(1)
    expect(await eventsOfUser(owner.id)).toMatchObject([
      { title: FIXED_TITLE, startAt: shiftStart, endAt: shiftEnd, fixed: true },
      { title: PROPOSED_TITLE, startAt: at(date, '12:00'), endAt: at(date, '13:00'), fixed: false },
    ])
  })

  test('warns about a fixed event that began the evening before', async ({ page, owner }) => {
    const date = day(2)
    const end = at(date, '06:00')
    const start = new Date(end.getTime() - OVERNIGHT_MS)
    await seedTimedEvent(owner.id, FIXED_TITLE, start, end, true)
    await propose(page, owner, { date, start: '05:30', end: '06:30' })

    await expect(status(page)).toHaveText(WARNING)
    await expect(confirmButton(page)).toHaveCount(0)
  })

  test('stays quiet for fixed events that only touch it, or a flexible one under it', async ({
    page,
    owner,
  }) => {
    const date = day(1)
    await seedHarmless(owner.id, date)
    await propose(page, owner, { date, start: '12:00', end: '13:00' })

    // Confirm appears only once the day's lookup has answered.
    await expect(confirmButton(page)).toBeVisible()
    await expect(status(page)).toHaveText('')
    await expect(addAnyway(page)).toHaveCount(0)
  })

  // The quiet test's control: a lookup that failed or found nothing is quiet too.
  test('names only the fixed event that overlaps, among ones that do not', async ({
    page,
    owner,
  }) => {
    const date = day(1)
    await seedHarmless(owner.id, date)
    await seedTimedEvent(owner.id, FIXED_TITLE, at(date, '12:30'), at(date, '12:45'), true)
    await propose(page, owner, { date, start: '12:00', end: '13:00' })

    await expect(status(page)).toHaveText(WARNING)
    await expect(confirmButton(page)).toHaveCount(0)
  })

  for (const [width, viewport] of WIDTHS) {
    for (const theme of THEMES) {
      test(`the warning has no axe violations at ${width}px in the ${theme} theme`, async ({
        page,
        owner,
      }) => {
        await page.setViewportSize(viewport)
        const date = day(1)
        await seedTimedEvent(owner.id, FIXED_TITLE, at(date, '09:00'), at(date, '17:00'), true)
        await propose(page, owner, { date, start: '12:00', end: '13:00' }, theme)
        await expect(status(page)).toHaveText(WARNING)
        await expect(addAnyway(page)).toBeInViewport({ ratio: 1 })
        // The chat log is its own scroll container: the page around it never overflows.
        const overflow = await page
          .getByTestId('chat-scroll')
          .evaluate((log) => log.scrollWidth - log.clientWidth)
        expect(overflow).toBe(0)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  }
})

const weekStrip = (scope: Page | Locator): Locator => scope.getByTestId('week-proposal-preview')
const block = (strip: Locator, variant: 'solid' | 'ghost' | 'confirmed'): Locator =>
  strip.locator(`[data-testid="week-block"][data-variant="${variant}"]`)

/** Twice a week for two weeks: Monday and Thursday at noon. */
function repeatingSwim(monday: string): Record<string, unknown> {
  return {
    title: PROPOSED_TITLE,
    date: monday,
    start: '12:00',
    end: '13:00',
    recurrence: 'weekly',
    recurrenceDays: ['Mon', 'Thu'],
    recurrenceCount: 2,
  }
}

/** A fixed shift on the Thursday only, so the first day alone is clear. */
async function seedThursdayShift(userId: string, monday: string): Promise<void> {
  const thursday = plusDays(monday, 3)
  await seedTimedEvent(userId, FIXED_TITLE, at(thursday, '09:00'), at(thursday, '17:00'), true)
}

/** How far the strip and its blocks run past the chat column or the page; all 0 when they fit. */
async function stripOverflow(strip: Locator): Promise<Record<string, number>> {
  return strip.evaluate((grid) => {
    const log = grid.closest('[data-testid="chat-scroll"]')!
    const page = document.documentElement
    const box = grid.getBoundingClientRect()
    const column = log.getBoundingClientRect()
    return {
      page: page.scrollWidth - page.clientWidth,
      log: log.scrollWidth - log.clientWidth,
      grid: box.left < column.left - 1 || box.right > column.right + 1 ? 1 : 0,
      blocks: [...grid.querySelectorAll('[data-testid="week-block"]')].filter((drawn) => {
        const { left, right } = drawn.getBoundingClientRect()
        return left < box.left - 1 || right > box.right + 1
      }).length,
    }
  })
}

test.describe('Cy proposes a repeating event', () => {
  test.beforeEach(() => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  })

  test('the popup strip shows a clash on a later day, and Confirm makes the series', async ({
    page,
    owner,
  }) => {
    const monday = nextMonday()
    const thursday = plusDays(monday, 3)
    await seedThursdayShift(owner.id, monday)
    await page.setViewportSize(DESKTOP)
    await fakeToolReply(page, 'proposeEvent', repeatingSwim(monday))
    await page.goto('/events')
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    // A click before hydration has no handler yet; once open, the fab is gone.
    await expect(async () => {
      if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Open Cy' }).click()
      await expect(panel).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
    }).toPass({ timeout: SETTLE_TIMEOUT_MS })
    const composer = panel.getByRole('textbox', { name: 'Message Cy' })
    await composer.fill('Find me two slots a week for a swim')
    await composer.press('Enter')

    await expect(status(page)).toHaveText(WARNING)
    await expect(panel.getByText('Repeats weekly · Mon · Thu · 2 weeks')).toBeVisible()
    await expect(panel.getByTestId('day-proposal-preview')).toHaveCount(0)
    const strip = weekStrip(panel)
    await expect(block(strip, 'solid')).toHaveCount(1)
    await expect(block(strip, 'ghost')).toHaveCount(2)
    const met = strip.locator('[data-testid="week-block"][data-overlap="true"]')
    await expect(met).toHaveCount(1)
    await expect(met).toHaveAttribute('data-day', thursday)
    expect(await stripOverflow(strip)).toEqual({ page: 0, log: 0, grid: 0, blocks: 0 })
    expect(await eventsOfUser(owner.id)).toHaveLength(1)

    await addAnyway(page).click()
    await confirmButton(page).click()
    await expect(panel.getByText('Added', { exact: true })).toBeVisible()
    await expect(block(strip, 'confirmed')).toHaveCount(2)
    await expect(block(strip, 'ghost')).toHaveCount(0)
    // Its four sessions over two weeks beside the shift.
    const events = await eventsOfUser(owner.id)
    expect(
      events.filter(({ title }) => title === PROPOSED_TITLE).map(({ startAt }) => startAt),
    ).toEqual([0, 3, 7, 10].map((offset) => at(plusDays(monday, offset), '12:00')))
    expect(events).toHaveLength(5)
  })

  test('full-width /chat draws no preview on the card', async ({ page, owner }) => {
    const monday = nextMonday()
    await seedThursdayShift(owner.id, monday)
    await page.setViewportSize(DESKTOP)
    await fakeToolReply(page, 'proposeEvent', repeatingSwim(monday))
    await page.goto(`/chat/${owner.conversationId}`)
    const composer = page.getByRole('textbox', { name: 'Message Cy' })
    await composer.fill('Find me two slots a week for a swim')
    await composer.press('Enter')

    await expect(status(page)).toHaveText(WARNING)
    await expect(weekStrip(page)).toHaveCount(0)
    await expect(page.getByTestId('chat-scroll').getByTestId('day-proposal-preview')).toHaveCount(0)
  })

  for (const theme of THEMES) {
    test(`the strip fits at 320px with no axe violations in the ${theme} theme`, async ({
      page,
      owner,
    }) => {
      await page.setViewportSize(NARROW)
      const monday = nextMonday()
      await seedThursdayShift(owner.id, monday)
      await fakeToolReply(page, 'proposeEvent', repeatingSwim(monday))
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(`/chat/${owner.conversationId}`)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      const composer = page.getByRole('textbox', { name: 'Message Cy' })
      await composer.fill('Find me two slots a week for a swim')
      await composer.press('Enter')

      await expect(status(page)).toHaveText(WARNING)
      await expect(weekStrip(page)).toBeVisible()
      await expect(async () =>
        expect(await stripOverflow(weekStrip(page))).toEqual({
          page: 0,
          log: 0,
          grid: 0,
          blocks: 0,
        }),
      ).toPass({ timeout: SETTLE_TIMEOUT_MS })
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
