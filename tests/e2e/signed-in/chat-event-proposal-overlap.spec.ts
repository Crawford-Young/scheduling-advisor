import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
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

  test('a card decided here is still Added after leaving the chat and coming back', async ({
    page,
    owner,
  }) => {
    const date = day(1)
    const followUps = await propose(page, owner, { date, start: '12:00', end: '13:00' })
    await confirmButton(page).click()
    await expect.poll(() => followUps.length).toBe(1)

    // An in-app move: the record lives in the tab, so no reload.
    await page.getByRole('link', { name: 'Events', exact: true }).first().click()
    await page.waitForURL('**/events')
    await page.goBack()
    await page.waitForURL(`**/chat/${owner.conversationId}`)

    await expect(page.getByText('Added', { exact: true })).toHaveCount(1)
    await expect(confirmButton(page)).toHaveCount(0)
    await expect(denyButton(page)).toHaveCount(0)
    expect(await eventsOfUser(owner.id)).toHaveLength(1)
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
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
