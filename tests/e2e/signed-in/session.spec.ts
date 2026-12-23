import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { TAB_BAR_HEIGHT_REM } from '@/lib/tab-bar'
import { axeViolations } from '../support/axe'
import { fabOverlaps } from '../support/fab-overlap'
import { settle } from '../support/settle'
import {
  SEEDED_SESSION_EVENT_ID,
  SEEDED_SESSION_EVENT_TITLE,
  SEEDED_USER,
} from '../support/e2e-config'
import { deleteEventsTitled, freshPrefix, seedTemplateSourceEvent } from '../support/database'
import type { SessionPlan } from '@/lib/schemas/session-plan'

// The session page (layout track, company-ops#31): one exercise list whose
// rows open their details inline on phones and in a second column from lg,
// with Start session and Save check-in in a sticky bar the Cy fab lifts above.
const SESSION_PATH = `/sessions/${SEEDED_SESSION_EVENT_ID}`
const PHONE = { width: 375, height: 812 }
const DESKTOP = { width: 1280, height: 800 }
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 10_000
const BAR_HEIGHT_VAR = '--sticky-action-bar-height'

interface Box {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/**
 * Opens the session and resolves once it is hydrated: the action bar publishes
 * its height on <html> from an effect, so the fab's lift is in place too.
 */
async function openSession(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
  // Seed the theme explicitly for both sides; never rely on the app default.
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(SESSION_PATH)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(
    page.getByRole('heading', { level: 1, name: SEEDED_SESSION_EVENT_TITLE }),
  ).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        (name) => getComputedStyle(document.documentElement).getPropertyValue(name),
        BAR_HEIGHT_VAR,
      ),
    )
    .not.toBe('')
}

async function boxOf(page: Page, selector: string): Promise<Box> {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
  })
}

/** The accessible name of the button under the centre of the named button, as hit-tested. */
async function buttonAtCentreOf(page: Page, name: string): Promise<string | null> {
  const button = page.getByRole('button', { name, exact: true })
  const box = await button.boundingBox()
  if (box === null) throw new Error(`${name} has no box`)
  return page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent?.trim() ?? null,
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  )
}

// Default root font size 16px: the bar is TAB_BAR_HEIGHT_REM rem tall.
const TAB_BAR_HEIGHT_PX = TAB_BAR_HEIGHT_REM * 16

test('at 1280px the Cy fab covers neither Start session nor Save check-in', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await openSession(page)
  const bar = page.getByRole('group', { name: 'Session actions' })
  await expect(bar).toBeVisible()
  // Hit-tested at rest: while the page's transition runs, its overlay takes the hit.
  await settle(page)
  expect(await buttonAtCentreOf(page, 'Start session')).toBe('Start session')
  expect(await buttonAtCentreOf(page, 'Save check-in')).toBe('Save check-in')
  // The fab rests above the bar, never across it.
  const fab = await boxOf(page, '[data-testid="chat-fab-wrapper"] button')
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  expect(fab.bottom).toBeLessThanOrEqual(barBox.top)
})

test('at 375px the fab is hidden and the bar sits above the tab bar', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  await expect(page.getByRole('group', { name: 'Session actions' })).toBeVisible()
  await expect(page.locator('[data-testid="chat-fab-wrapper"]')).toBeHidden()
  // Polled: the bar rides the page's reveal, and starts below the fold on a cold load.
  await expect.poll(() => buttonAtCentreOf(page, 'Start session')).toBe('Start session')
  await expect.poll(() => buttonAtCentreOf(page, 'Save check-in')).toBe('Save check-in')
  const tabBar = await boxOf(page, 'nav[aria-label="Main"]')
  // The bar's 1px top border makes it 65px tall, so allow a pixel either way.
  expect(Math.abs(tabBar.top - (PHONE.height - TAB_BAR_HEIGHT_PX))).toBeLessThanOrEqual(1)
  // The bar rides the page's reveal animation, so wait for it to settle above the tab bar.
  await expect
    .poll(async () => (await boxOf(page, '[role="group"][aria-label="Session actions"]')).bottom)
    .toBeLessThanOrEqual(tabBar.top + 1)
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(PHONE.width)
})

test('a phone opens one row at a time, inline, and the bar sticks to the bottom of main', async ({
  page,
}) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  const list = page.getByRole('list', { name: 'Plan items' })
  await page.getByRole('button', { name: 'Details, Push-up' }).click()
  const pushUp = page.getByRole('group', { name: 'Details, Push-up' })
  await expect(list.getByRole('group', { name: 'Details, Push-up' })).toBeVisible()
  await expect(pushUp.getByLabel('Set 1')).toBeVisible()
  await page.getByRole('button', { name: 'Details, Goblet squat' }).click()
  await expect(pushUp).toHaveCount(0)
  // The plan is taller than the phone, so the bar sits on main's bottom edge (above the tab bar).
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  const mainBox = await boxOf(page, 'main')
  expect(Math.round(barBox.bottom)).toBe(Math.round(mainBox.bottom))
})

// StaggerReveal wraps the page in transformed motion.divs (an 8px rise). A transform
// makes a fixed descendant's containing block, but not a sticky one's: the bar must
// stay on main's bottom edge (within the rise) from its first painted frame.
const STAGGER_RISE_PX = 8

test('the bar sits on the bottom edge of main while the reveal animation runs', async ({
  page,
}) => {
  await page.setViewportSize(PHONE)
  await page.addInitScript(() => {
    const samples: number[] = []
    Object.assign(window, { barBottoms: samples })
    const sample = (): void => {
      const bar = document.querySelector('[role="group"][aria-label="Session actions"]')
      if (bar !== null) samples.push(bar.getBoundingClientRect().bottom)
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await openSession(page)
  await page.waitForTimeout(SETTLE_TIMEOUT_MS / 10)
  const mainBottom = Math.round((await boxOf(page, 'main')).bottom)
  const raw = await page.evaluate(() => (window as unknown as { barBottoms: number[] }).barBottoms)
  // A zero rect is the frame before the stylesheet laid the bar out.
  const samples = raw.filter((bottom) => bottom > 0)
  expect(samples.length).toBeGreaterThan(0)
  for (const bottom of samples) {
    expect(bottom).toBeGreaterThanOrEqual(mainBottom - 1)
    expect(bottom).toBeLessThanOrEqual(mainBottom + STAGGER_RISE_PX + 1)
  }
  expect(Math.round(samples.at(-1) ?? 0)).toBe(mainBottom)
})

test('from lg the first row with details shows in a column beside the list', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await openSession(page)
  const column = page.getByRole('group', { name: 'Details, Brisk walk' })
  await expect(column).toBeVisible()
  await expect(page.getByRole('list', { name: 'Plan items' }).locator(column)).toHaveCount(0)
})

// A short desktop window stands in for a long plan: the lower rows sit below the fold.
const SHORT_DESKTOP = { width: 1280, height: 480 }

test('from lg a lower row opens its details in view, beside the list', async ({ page }) => {
  await page.setViewportSize(SHORT_DESKTOP)
  await openSession(page)
  const button = page.getByRole('button', { name: 'Details, Finisher' })
  await button.scrollIntoViewIfNeeded()
  await button.click()
  const column = page.getByRole('group', { name: 'Details, Finisher' })
  await expect(column).toBeVisible()
  const box = await boxOf(page, '[role="group"][aria-label="Details, Finisher"]')
  const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
  expect(box.top).toBeGreaterThanOrEqual(0)
  expect(box.top).toBeLessThan(barBox.top)
})

// Short desktop windows (#215): the details column is taller than what main
// shows between the top bar and the action bar, so it must cap itself and
// scroll inside, and the page keeps the fab's strip clear above the bar.
const SHORT_DESKTOPS = [SHORT_DESKTOP, { width: 1280, height: 600 }] as const
// Between md and lg: one column, so the plan's last line runs under the fab.
const TABLET = { width: 900, height: 800 }
// The gap kept between the fab and the content it would otherwise cover.
const FAB_GAP_PX = 16
// Layout rounds edges to fractions of a pixel.
const SUBPIXEL_PX = 0.5
const BAR = '[role="group"][aria-label="Session actions"]'
const FAB = '[data-testid="chat-fab-wrapper"] button'
const PUSH_UP_DETAILS = '[role="group"][aria-label="Details, Push-up"]'

async function openPushUpDetails(page: Page): Promise<void> {
  const button = page.getByRole('button', { name: 'Details, Push-up' })
  await button.scrollIntoViewIfNeeded()
  await button.click()
  await expect(page.getByRole('group', { name: 'Details, Push-up' })).toBeVisible()
}

function scrollMainToEnd(page: Page): Promise<void> {
  // Instant: the app scrolls smoothly, which would leave scrollTop at 0 here.
  return page.evaluate(() => {
    const main = document.querySelector('main')!
    main.scrollTo({ top: main.scrollHeight, behavior: 'instant' })
  })
}

for (const viewport of SHORT_DESKTOPS) {
  const size = `${viewport.width}x${viewport.height}`

  test(`at ${size} the opened details column is fully reachable`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openSession(page)
    await openPushUpDetails(page)
    // The bordered box around the details: the column that sticks beside the list.
    const column = page.getByRole('group', { name: 'Details, Push-up' }).locator('xpath=..')

    // Polled: the page's reveal moves boxes until it settles.
    await expect
      .poll(async () => {
        await scrollMainToEnd(page)
        const box = await boxOf(page, `${PUSH_UP_DETAILS} >> xpath=..`)
        const main = await boxOf(page, 'main')
        const bar = await boxOf(page, BAR)
        return { underTopBar: box.top < main.top, underActionBar: box.bottom > bar.top }
      })
      .toEqual({ underTopBar: false, underActionBar: false })
    expect(await fabOverlaps(page)).toEqual([])

    // Its own scroll reaches both ends: the name at the top, the note at the bottom.
    const within = async (selector: string): Promise<boolean> => {
      const outer = await boxOf(page, `${PUSH_UP_DETAILS} >> xpath=..`)
      const inner = await boxOf(page, `${PUSH_UP_DETAILS} >> ${selector}`)
      return inner.top >= outer.top - SUBPIXEL_PX && inner.bottom <= outer.bottom + SUBPIXEL_PX
    }
    await column.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }))
    expect(await within('input >> nth=-1')).toBe(true)
    expect(await fabOverlaps(page)).toEqual([])
    await column.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
    expect(await within('p >> nth=0')).toBe(true)
    // Main did not move: the column scrolled, not the page.
    const main = await boxOf(page, 'main')
    expect((await boxOf(page, `${PUSH_UP_DETAILS} >> xpath=..`)).top).toBeGreaterThanOrEqual(
      main.top,
    )
  })

  test(`at ${size} the details column keeps a gutter under the lifted Cy fab`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await openSession(page)
    await openPushUpDetails(page)
    await expect
      .poll(async () => {
        await scrollMainToEnd(page)
        const column = await boxOf(page, `${PUSH_UP_DETAILS} >> xpath=..`)
        return (await boxOf(page, FAB)).top - column.bottom
      })
      .toBeGreaterThanOrEqual(FAB_GAP_PX - SUBPIXEL_PX)
    // The fab still rests above the bar, never across it.
    expect((await boxOf(page, FAB)).bottom).toBeLessThanOrEqual((await boxOf(page, BAR)).top)
  })
}

test('at 1280x480 the details column scrolls from the keyboard, with a visible focus ring', async ({
  page,
}) => {
  await page.setViewportSize(SHORT_DESKTOP)
  await openSession(page)
  await openPushUpDetails(page)
  const column = page.getByRole('region', { name: 'Exercise details' })
  await expect(column).toBeVisible()
  // Shift+Tab from the first field: a real keyboard move, so :focus-visible applies.
  await column.locator('input').first().focus()
  await page.keyboard.press('Shift+Tab')
  await expect(column).toBeFocused()
  const ring = await column.evaluate((el) => {
    const style = getComputedStyle(el)
    return {
      outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0,
      shadow: style.boxShadow !== 'none',
    }
  })
  expect(ring.outline || ring.shadow).toBe(true)
  // The column scrolls (that is why it is a tab stop): End must move it.
  expect(await column.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  // Focusing the first field may have scrolled it; start from the top, then End must move it.
  await column.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }))
  expect(await column.evaluate((el) => el.scrollTop)).toBe(0)
  await page.keyboard.press('End')
  await expect
    .poll(() => column.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1)
  expect(await column.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})

// A column that fits all its content has nothing to scroll, so it is no tab stop.
test('at 1280x800 the details column fits and is not a tab stop', async ({ page }) => {
  await page.setViewportSize(DESKTOP)
  await openSession(page)
  const column = page.getByRole('region', { name: 'Exercise details' })
  await expect(column).toBeVisible()
  await expect.poll(() => column.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true)
  await expect(column).not.toHaveAttribute('tabindex')
})

// The fab dragged to the top right rests where the sticky details column sticks.
const TOP_RIGHT_FAB_VIEWPORT = { width: 1280, height: 600 }

test('a fab parked top right does not cover the sticky details column', async ({ page }) => {
  await page.addInitScript(() =>
    window.localStorage.setItem('chat-fab-position', JSON.stringify({ corner: 'top-right' })),
  )
  await page.setViewportSize(TOP_RIGHT_FAB_VIEWPORT)
  await openSession(page)
  await openPushUpDetails(page)
  await expect
    .poll(async () => {
      await scrollMainToEnd(page)
      const column = await boxOf(page, `${PUSH_UP_DETAILS} >> xpath=..`)
      const fab = await boxOf(page, FAB)
      // Either wholly below the fab, or clear of it sideways.
      return Math.max(column.top - fab.bottom, column.left - fab.right, fab.left - column.right)
    })
    .toBeGreaterThanOrEqual(FAB_GAP_PX - SUBPIXEL_PX)
  expect(await fabOverlaps(page)).toEqual([])
})

// A short plan on a tall window: the bar rests on main's bottom edge instead of
// floating under the plan, and the fab clearance adds no scroll of its own.
const TALL_DESKTOP = { width: 1280, height: 1600 }

test('a short plan fills the window, with the bar on main’s bottom edge', async ({ page }) => {
  await page.setViewportSize(TALL_DESKTOP)
  await openSession(page)
  await expect
    .poll(async () => {
      const bar = await boxOf(page, BAR)
      const main = await boxOf(page, 'main')
      return Math.round(bar.bottom - main.bottom)
    })
    .toBe(0)
  expect(
    await page.evaluate(() => {
      const main = document.querySelector('main')!
      return main.scrollHeight - main.clientHeight
    }),
  ).toBeLessThanOrEqual(1)
})

test('at 900px the plan ends a gutter above the lifted Cy fab', async ({ page }) => {
  await page.setViewportSize(TABLET)
  await openSession(page)
  await expect
    .poll(async () => {
      await scrollMainToEnd(page)
      const lastLine = await page
        .getByText('This plan is not medical advice.')
        .evaluate((el) => el.getBoundingClientRect().bottom)
      return (await boxOf(page, FAB)).top - lastLine
    })
    .toBeGreaterThanOrEqual(FAB_GAP_PX - SUBPIXEL_PX)
  expect(await fabOverlaps(page)).toEqual([])
  expect((await boxOf(page, FAB)).bottom).toBeLessThanOrEqual((await boxOf(page, BAR)).top)
})

test('a timer opened on a lower row scrolls clear of the sticky bar', async ({ page }) => {
  await page.setViewportSize(PHONE)
  await openSession(page)
  await page.getByRole('button', { name: 'Start timer, Finisher' }).click()
  const panel = page.getByRole('group', { name: 'Timer, Finisher' })
  await expect(panel).toBeVisible()
  await expect
    .poll(async () => {
      const box = await boxOf(page, '[aria-label="Timer, Finisher"]')
      const barBox = await boxOf(page, '[role="group"][aria-label="Session actions"]')
      return box.bottom <= barBox.top + 1
    })
    .toBe(true)
})

for (const theme of THEMES) {
  for (const viewport of [PHONE, DESKTOP]) {
    test(`${SESSION_PATH} has no WCAG AA axe violations at ${viewport.width}px with a row open, in the ${theme} theme`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await openSession(page, theme)
      await page.getByRole('button', { name: 'Details, Push-up' }).click()
      await expect(page.getByRole('group', { name: 'Details, Push-up' })).toBeVisible()
      // Retried briefly: an element still mid reveal-fade reads as low contrast.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  // At the capped height the details column scrolls inside itself and is a tab stop.
  test(`${SESSION_PATH} has no WCAG AA axe violations at the capped height, in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize(SHORT_DESKTOP)
    await openSession(page, theme)
    await openPushUpDetails(page)
    await expect(page.getByRole('region', { name: 'Exercise details' })).toHaveAttribute(
      'tabindex',
      '0',
    )
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })

  test(`the check-in error in the action bar meets WCAG AA in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize(PHONE)
    await openSession(page, theme)
    await page.getByRole('button', { name: 'Details, Push-up' }).click()
    await page.getByRole('group', { name: 'Details, Push-up' }).getByLabel('Set 1').fill('')
    await page.getByRole('button', { name: 'Save check-in' }).click()
    // Scoped to the bar: Next's route announcer is a second, empty alert.
    await expect(
      page.getByRole('group', { name: 'Session actions' }).getByRole('alert'),
    ).not.toBeEmpty()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// Editing the plan by hand (cybond-specs#2). Each test seeds a session of its
// own and deletes it, so the seeded session the tests above read never changes.
const EDIT_SCOPE = 'Plan edit'
const EDIT_PHONE = { width: 390, height: 844 }
// Far past the days the calendar specs read.
const EDIT_DAYS_AHEAD = 120
const MS_PER_DAY = 24 * 60 * 60 * 1000
const MS_PER_HOUR = 60 * 60 * 1000

const EDIT_PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'push-up',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
          cues: ['Brace your core'],
        },
        {
          id: 'squat',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 10, restSec: 60, weight: '12 kg' },
          cues: [],
        },
        {
          id: 'plank',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 2, holdSec: 30, perSide: true },
          cues: [],
        },
        {
          id: 'finisher',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 3,
            parts: [{ id: 'burpee', name: 'Burpee', dose: { kind: 'duration', minutes: 0.5 } }],
          },
          cues: [],
        },
      ],
    },
  ],
}

/** Seeds this test's own session, opens it, runs `body`, then deletes it. */
async function withOwnSession(
  page: Page,
  slug: string,
  theme: (typeof THEMES)[number],
  body: () => Promise<void>,
): Promise<void> {
  const prefix = await freshPrefix(EDIT_SCOPE, slug)
  const title = `${prefix} session`
  const startAt = new Date(Date.now() + EDIT_DAYS_AHEAD * MS_PER_DAY)
  try {
    const eventId = await seedTemplateSourceEvent(SEEDED_USER.id, {
      title,
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      color: 'green',
      details: [{ id: 'plan', kind: 'exercise', plan: EDIT_PLAN, shared: false }],
    })
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto(`/sessions/${eventId}`)
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
    // Hydrated once the action bar has published its height.
    await expect
      .poll(() =>
        page.evaluate(
          (name) => getComputedStyle(document.documentElement).getPropertyValue(name),
          BAR_HEIGHT_VAR,
        ),
      )
      .not.toBe('')
    await body()
  } finally {
    await deleteEventsTitled(prefix)
  }
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const widths = await page.evaluate(() => {
    const main = document.querySelector('main')!
    return {
      page: document.documentElement.scrollWidth,
      main: main.scrollWidth - main.clientWidth,
    }
  })
  expect(widths.page).toBeLessThanOrEqual(EDIT_PHONE.width)
  expect(widths.main).toBeLessThanOrEqual(0)
}

test('a plan edited by hand on a phone is still there after a reload', async ({ page }) => {
  await page.setViewportSize(EDIT_PHONE)
  await withOwnSession(page, 'keeps the edit', 'dark', async () => {
    await page.getByRole('button', { name: 'Edit plan' }).click()
    const list = page.getByRole('list', { name: 'Exercises' })
    await expect(list).toBeVisible()

    await page.getByRole('button', { name: 'Edit, Push-up' }).click()
    await list.getByLabel('Sets', { exact: true }).fill('4')
    await expectNoSidewaysScroll(page)

    await page.getByRole('button', { name: 'Edit, Goblet squat' }).click()
    await page.getByRole('button', { name: 'Swap for another exercise' }).click()
    await list.getByLabel('Name', { exact: true }).fill('Step-up')

    await page.getByRole('button', { name: 'Move Side plank up' }).click()
    await page.getByRole('button', { name: 'Remove Finisher' }).click()
    await page.getByRole('button', { name: 'Save plan' }).click()

    await expect(page.getByRole('button', { name: 'Edit plan' })).toBeFocused()
    await expect(page.getByRole('status').filter({ hasText: 'Plan saved' })).toHaveCount(1)

    await page.reload()
    const saved = page.getByRole('list', { name: 'Plan items' })
    await expect(saved.getByRole('heading', { level: 3 })).toHaveText([
      'Push-up',
      'Side plank',
      'Step-up',
    ])
    await expect(saved).toContainText('4 sets of 8 to 12, rest 90 s')
    await expect(saved).toContainText('3 sets of 10 at 12 kg, rest 60 s')
    await expectNoSidewaysScroll(page)
  })
})

test('a saved plan never shows the old one on the way', async ({ page }) => {
  await withOwnSession(page, 'no flash', 'dark', async () => {
    await page.getByRole('button', { name: 'Edit plan' }).click()
    await page.getByRole('button', { name: 'Edit, Push-up' }).click()
    await page
      .getByRole('list', { name: 'Exercises' })
      .getByLabel('Name', { exact: true })
      .fill('Dip')
    // Every heading list the page puts on screen from here on, one entry per change.
    const shown = await page.evaluateHandle(() => {
      const seen: string[] = []
      new MutationObserver(() => {
        const list = document.querySelector('[aria-label="Plan items"]')
        const names = [...(list?.querySelectorAll('h3') ?? [])].map((h) => h.textContent).join(', ')
        if (names !== '' && names !== seen.at(-1)) seen.push(names)
      }).observe(document.body, { childList: true, subtree: true, characterData: true })
      return seen
    })
    await page.getByRole('button', { name: 'Save plan' }).click()

    const saved = page.getByRole('list', { name: 'Plan items' })
    await expect(saved.getByRole('heading', { level: 3, name: 'Dip' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit plan' })).toBeFocused()
    expect(await shown.jsonValue()).toEqual([expect.stringMatching(/^Dip, /)])
  })
})

test('a field the save refuses is scrolled clear of the sticky bar on a phone', async ({
  page,
}) => {
  await page.setViewportSize(EDIT_PHONE)
  await withOwnSession(page, 'refused field', 'dark', async () => {
    await page.getByRole('button', { name: 'Edit plan' }).click()
    await page.getByRole('button', { name: 'Edit, Push-up' }).click()
    const sets = page.getByRole('list', { name: 'Exercises' }).getByLabel('Sets', { exact: true })
    await sets.fill('abc')
    await page.locator('main').evaluate((el) => el.scrollTo(0, 0))
    await page.getByRole('button', { name: 'Save plan' }).click()

    await expect(sets).toBeFocused()
    const bar = page.getByRole('group', { name: 'Session actions' })
    await expect(async () => {
      const field = (await sets.boundingBox())!
      expect(field.y + field.height).toBeLessThanOrEqual((await bar.boundingBox())!.y)
    }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  })
})

for (const theme of THEMES) {
  test(`the open plan editor has no WCAG AA axe violations at 390px, in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize(EDIT_PHONE)
    await withOwnSession(page, `axe ${theme}`, theme, async () => {
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await page.getByRole('button', { name: 'Edit plan' }).click()
      // A row of sets, then a circuit: the two widest shapes.
      for (const name of ['Push-up', 'Finisher']) {
        await page.getByRole('button', { name: `Edit, ${name}` }).click()
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
        await expectNoSidewaysScroll(page)
      }
    })
  })
}
