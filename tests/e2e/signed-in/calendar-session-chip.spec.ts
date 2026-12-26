import type { BrowserContext, Locator, Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { axeViolations } from '../support/axe'
import { isoDay, openCalendar } from '../support/calendar'
import {
  createSession,
  deleteSession,
  deleteUser,
  executeRaw,
  firstRunState,
  seedHoursUser,
  seedTemplateSourceEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { test as base, expect } from '../support/test'

// A planned session's chip shows what is in it (cybond-specs#2), on its owner's
// calendar only. Each test seeds its own two users on fixed dates: the owner,
// signed in, and a stranger who opens the owner's profile.
const DAY = Date.UTC(2026, 2, 11)
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const WAKE_MINUTES = 7 * 60
const SLEEP_MINUTES = 21 * 60
const COLD_ROUTE_TIMEOUT_MS = 120_000
const SETTLE_TIMEOUT_MS = 10_000

const LINE = 'Squat, Push-up, Row +1 more'
const OTHER_LINE = 'Deadlift, Dip'
const SHORT_LINE = 'Ankle circles, Hip opener'
const HALF_HOUR_LINE = 'Easy jog, Strides'
const TITLE = 'Strength'
const SHORT_TITLE = 'Stretch'
const HALF_HOUR_TITLE = 'Warm-up run'
const PLAIN_TITLE = 'Team call'
/** Every exercise name seeded, the round's parts and its own name included. */
const PLAN_WORDS = [
  ...['Squat', 'Push-up', 'Row', 'Plank', 'Finisher', 'Deadlift', 'Dip'],
  ...['Ankle circles', 'Hip opener', 'Easy jog', 'Strides'],
]

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 900 },
] as const
const THEMES = ['light', 'dark'] as const

const DOSE = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60 } as const

function item(name: string): SessionItem {
  return { id: name, name, dose: DOSE, cues: [] }
}

function planOf(...items: SessionItem[]): SessionPlan {
  return { routes: [{ id: 'main', name: 'Main', items: items as [SessionItem] }] }
}

const FINISHER: SessionItem = {
  ...item('Finisher'),
  dose: {
    kind: 'circuit',
    rounds: 3,
    parts: [
      { id: 'row', name: 'Row', dose: DOSE },
      { id: 'plank', name: 'Plank', dose: DOSE },
    ],
  },
}

interface Planned {
  readonly title: string
  readonly start: number
  readonly minutes: number
  readonly plan?: SessionPlan
}

const EVENTS: readonly Planned[] = [
  {
    title: TITLE,
    start: DAY + 9 * HOUR_MS,
    minutes: 60,
    plan: planOf(item('Squat'), item('Push-up'), FINISHER),
  },
  {
    title: SHORT_TITLE,
    start: DAY + 11 * HOUR_MS,
    minutes: 15,
    plan: planOf(item('Ankle circles'), item('Hip opener')),
  },
  {
    title: HALF_HOUR_TITLE,
    start: DAY + 12 * HOUR_MS,
    minutes: 30,
    plan: planOf(item('Easy jog'), item('Strides')),
  },
  { title: PLAIN_TITLE, start: DAY + 14 * HOUR_MS, minutes: 60 },
  {
    title: TITLE,
    start: DAY + DAY_MS + 9 * HOUR_MS,
    minutes: 60,
    plan: planOf(item('Deadlift'), item('Dip')),
  },
]

interface Fixtures {
  /** The signed-in owner's username. */
  readonly owner: string
}

async function signIn(context: BrowserContext, userId: string, url: string): Promise<string> {
  const token = await createSession(userId)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url, httpOnly: true, sameSite: 'Lax' },
  ])
  return token
}

const HOURS = {
  workingHoursStart: WAKE_MINUTES,
  workingHoursEnd: SLEEP_MINUTES,
  dayOverrides: {},
}

const test = base.extend<Fixtures>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const id = await seedHoursUser(HOURS)
      for (const { title, start, minutes, plan } of EVENTS) {
        await seedTemplateSourceEvent(id, {
          title,
          startAt: new Date(start),
          endAt: new Date(start + minutes * MINUTE_MS),
          color: plan === undefined ? 'amber' : 'blue',
          details:
            plan === undefined ? [] : [{ id: 'plan', kind: 'exercise', plan, shared: false }],
        })
      }
      const { username } = await firstRunState(id)
      const token = await signIn(context, id, baseURL!)
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(username!)
      await deleteSession(token)
      await deleteUser(id)
    },
    { auto: true },
  ],
})

/** The chip buttons whose name starts with `title`. */
function chips(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${title}\\b`) })
}

/** The title is drawn, between its chip's top and bottom edges. A cut in its width is not checked. */
async function expectTitleReadable(chip: Locator, title: string): Promise<void> {
  const outer = (await chip.boundingBox())!
  const words = chip.getByText(title, { exact: true })
  await expect(words).toBeVisible()
  const inner = (await words.boundingBox())!
  expect(inner.y).toBeGreaterThanOrEqual(outer.y - 1)
  expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 1)
  // The chip's content is no taller than the chip.
  expect(await chip.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
}

async function expectAxeClean(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    test(`session chips name their exercises where a line is free (${viewport.width}, ${theme})`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.setViewportSize(viewport)
      const region = await openCalendar(page, '3day', DAY, { theme })

      // Two sessions with one title read apart, the line after the title.
      const [first, second] = [chips(region, TITLE).nth(0), chips(region, TITLE).nth(1)]
      await expect(first).toContainText(LINE)
      await expect(second).toContainText(OTHER_LINE)
      await expect(first).toHaveAccessibleName(new RegExp(`^${TITLE}\\b.*Squat.*, 9:00`))
      await expectTitleReadable(first, TITLE)
      await expectTitleReadable(second, TITLE)

      // Too short for a third line: the title and the time alone.
      for (const [title, line] of [
        [SHORT_TITLE, SHORT_LINE],
        [HALF_HOUR_TITLE, HALF_HOUR_LINE],
      ] as const) {
        const short = chips(region, title)
        await expectTitleReadable(short, title)
        await expect(short).not.toContainText(line)
      }
      // No plan, no line: the name is the title and the time range, as ever.
      await expect(chips(region, PLAIN_TITLE)).toHaveAccessibleName(/^Team call\s*, 2:00–3:00 PM$/)
      await expectAxeClean(page)

      // A short session's exercises are in its popover, once.
      await chips(region, SHORT_TITLE).click()
      const popover = page.getByRole('dialog').filter({ hasText: SHORT_TITLE })
      await expect(popover.getByRole('link', { name: 'Open session' })).toBeVisible()
      await expect(popover.getByText(SHORT_LINE, { exact: true })).toHaveCount(1)
      await expect(popover.getByText(/\d items?/)).toHaveCount(0)
      await expectAxeClean(page)
    })
  }
}

test('someone who sees only busy is sent none of it, nor is a friend preview', async ({
  browser,
  baseURL,
  page,
  owner,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  const week = isoDay(DAY - 3 * DAY_MS)
  await executeRaw(
    `update events set visibility = 'busy' where user_id = (select id from users where username = '${owner}')`,
  )

  /** The page's document, RSC payload included, and what it drew. */
  async function opened(viewer: Page, path: string): Promise<string> {
    const response = await viewer.goto(path)
    const html = await response!.text()
    await expect(viewer.getByRole('button', { name: /^Busy\b/ }).first()).toBeVisible()
    return `${html}\n${await viewer.locator('body').innerText()}`
  }

  // The owner's own profile as a friend sees it.
  const preview = await opened(page, `/u/${owner}?as=friend&week=${week}`)

  const strangerId = await seedHoursUser(HOURS)
  const context = await browser.newContext({ timezoneId: E2E_TIMEZONE })
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  const token = await signIn(context, strangerId, baseURL!)
  const stranger = await context.newPage()
  const seen = await opened(stranger, `/u/${owner}?week=${week}`)

  for (const sent of [preview, seen]) {
    // The rows did arrive, as spans.
    expect(sent).toContain('busy')
    for (const word of [...PLAN_WORDS, TITLE, SHORT_TITLE, PLAIN_TITLE]) {
      expect(sent.match(new RegExp(`\\b${word}\\b`)), word).toBeNull()
    }
    expect(sent).not.toContain('sessionSummaries')
  }

  await context.close()
  await deleteSession(token)
  await deleteUser(strangerId)
})
