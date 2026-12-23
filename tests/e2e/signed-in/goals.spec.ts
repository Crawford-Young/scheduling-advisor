import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  RUNNING_GOAL_ENTRIES,
  createSession,
  deleteSession,
  deleteUser,
  goalRowCounts,
  measureEntryCount,
  seedGoalsUser,
  seedRunningGoal,
  seedUnusedMeasure,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { coveredBy } from '../support/fab-overlap'
import { settle } from '../support/settle'

// cybond-specs#39 slice 1 against the real database: build a goal in the UI,
// log, delete and edit entries, archive, restore and delete it, delete a
// measure nothing uses, and axe /goals,
// /goals/new and a goal page in both themes at both widths. Each test signs in
// as its OWN fresh user (seedGoalsUser), so no shared row changes.
const test = base.extend<{ readonly owner: { readonly id: string } }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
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
const WIDTHS = [
  ['375', PHONE],
  ['1280', DESKTOP],
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Each hydration probe waits this long before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// Create goal saves, then the goal's own page compiles cold on a dev server.
const SAVE_TIMEOUT_MS = 30_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const SUNDAY = 0
// The chart's entry dots: DOT_WIDTH in src/components/goals/target-chart.tsx.
const DOT_DIAMETER_PX = 8
// Antialiasing blurs a painted edge by about a pixel on each side.
const DOT_TOLERANCE_PX = 2
// A pixel this far (summed RGB distance) from the chart's background is paint.
const PAINT_DISTANCE = 60

const GOAL_TITLE = 'Run 30 km a week'
const MEASURE = 'Run distance'
const SEEDED_TITLE = 'Morning runs'
const SEEDED_MEASURE = 'Morning distance'
const ARCHIVED_TITLE = 'Winter base'
const UNUSED_MEASURE = 'Old swim distance'

type Theme = (typeof THEMES)[number]

/** The date the server reads "today" as (the dev server and the user both run in UTC). */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

async function pinTheme(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
}

async function open(page: Page, path: string, heading: string, theme: Theme): Promise<void> {
  await pinTheme(page, theme)
  await page.goto(path)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await settle(page)
  // A modal (the sharing step, say) would hide the page from axe and the clicks.
  await expect(page.getByRole('dialog').or(page.getByRole('alertdialog'))).toHaveCount(0)
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
}

/**
 * Saves the whole page. The app scrolls inside its own container, so a
 * full-page shot stops at the fold: grow the viewport by the deepest
 * scroller's hidden height first, then put it back.
 */
async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  const viewport = page.viewportSize()!
  const hidden = await page.evaluate(() =>
    Math.max(
      0,
      ...[...document.querySelectorAll('*')]
        .filter((el) => ['auto', 'scroll'].includes(getComputedStyle(el).overflowY))
        .map((el) => el.scrollHeight - el.clientHeight),
    ),
  )
  await page.setViewportSize({ width: viewport.width, height: viewport.height + hidden })
  await settle(page)
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
  await page.setViewportSize(viewport)
}

/** Opens an alert dialog from its trigger, retrying a click that landed before hydration. */
async function openDialog(page: Page, trigger: string, title: string): Promise<Locator> {
  const dialog = page.getByRole('alertdialog', { name: title })
  await expect(async () => {
    await page.getByRole('button', { name: trigger, exact: true }).click()
    await expect(dialog).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  return dialog
}

function logForm(page: Page, measure: string): Locator {
  return page.getByRole('form', { name: `Log ${measure}` })
}

function entries(page: Page, measure: string): Locator {
  return page.getByRole('list', { name: `${measure} entries` }).getByRole('listitem')
}

async function logEntry(page: Page, measure: string, km: number, count: number): Promise<void> {
  const form = logForm(page, measure)
  await form.getByLabel('Value (km)', { exact: true }).fill(String(km))
  await form.getByRole('button', { name: 'Log', exact: true }).click()
  await expect(entries(page, measure)).toHaveCount(count)
}

/**
 * Resolves once the target's own reveal is over. The page's staggered reveal
 * renders each block transparent and 8px low, and only starts it rising at
 * hydration, so `settle` can pass before any animation exists. At rest no
 * ancestor carries an opacity or a transform.
 */
async function revealed(target: Locator): Promise<void> {
  await expect
    .poll(() =>
      target.evaluate((el) => {
        for (let node = el.parentElement; node !== null; node = node.parentElement) {
          const style = getComputedStyle(node)
          if (style.opacity !== '1' || style.transform !== 'none') return false
        }
        return true
      }),
    )
    .toBe(true)
}

interface DotExtent {
  readonly painted: boolean
  readonly width: number
  readonly height: number
}

/**
 * Each entry dot's painted width and height in CSS pixels, read off a real
 * screenshot of the chart with everything but the dots hidden. The page's own
 * canvas decodes the PNG, so no image library is needed.
 */
async function dotExtents(page: Page, chart: Locator): Promise<DotExtent[]> {
  await chart.scrollIntoViewIfNeeded()
  // A chart still rising moves between the centres being read and the shot,
  // so a dot is measured across a chord instead of its diameter.
  await revealed(chart)
  await chart.evaluate((svg) => {
    for (const child of svg.querySelectorAll(':scope > :not([data-point])')) {
      ;(child as SVGElement).style.display = 'none'
    }
  })
  const box = (await chart.boundingBox())!
  const centres = await chart.evaluate((svg) =>
    [...svg.querySelectorAll<SVGLineElement>('[data-point]')].map((line) => {
      const at = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(
        line.getScreenCTM()!,
      )
      return { x: at.x, y: at.y }
    }),
  )
  const png = await page.screenshot({ clip: box, scale: 'css', animations: 'disabled' })
  return page.evaluate(
    async ({ data, centres, box, distance }) => {
      const image = new Image()
      image.src = `data:image/png;base64,${data}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(image, 0, 0)
      const pixels = ctx.getImageData(0, 0, image.width, image.height).data
      function rgb(x: number, y: number): number[] {
        const i = (y * image.width + x) * 4
        return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!]
      }
      // The top row's middle: above every dot (the plot is inset), inside the rounding.
      const background = rgb(Math.floor(image.width / 2), 1)
      function paint(x: number, y: number): boolean {
        if (x < 0 || y < 0 || x >= image.width || y >= image.height) return false
        const [r, g, b] = rgb(x, y)
        const [br, bg, bb] = background
        return Math.abs(r! - br!) + Math.abs(g! - bg!) + Math.abs(b! - bb!) > distance
      }
      function run(x: number, y: number, dx: number, dy: number): number {
        let n = 0
        while (paint(x + (n + 1) * dx, y + (n + 1) * dy)) n += 1
        return n
      }
      return centres.map((c) => {
        const x = Math.round(c.x - box.x)
        const y = Math.round(c.y - box.y)
        const painted = paint(x, y)
        return {
          painted,
          width: painted ? 1 + run(x, y, -1, 0) + run(x, y, 1, 0) : 0,
          height: painted ? 1 + run(x, y, 0, -1) + run(x, y, 0, 1) : 0,
        }
      })
    },
    { data: png.toString('base64'), centres, box, distance: PAINT_DISTANCE },
  )
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test.describe('goals at 1280px', () => {
  test.use({ viewport: DESKTOP })

  test('builds a weekly distance goal, logs two runs, reads its status, deletes and edits a run', async ({
    page,
    owner,
  }) => {
    await open(page, '/goals', 'Goals', 'dark')
    await expect(page.getByRole('heading', { name: 'No goals yet' })).toBeVisible()
    await page.getByRole('link', { name: 'New goal' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'New goal' })).toBeVisible()

    // Choosing Distance relabels the value field with the unit: the hydration probe.
    await expect(async () => {
      await page.getByLabel('It measures', { exact: true }).selectOption('distance')
      await expect(page.getByLabel('Value (km)', { exact: true })).toBeVisible({
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
    await page.getByLabel('Title', { exact: true }).fill(GOAL_TITLE)
    await page.getByLabel('Measure name', { exact: true }).fill(MEASURE)
    await page.getByLabel('Goal type', { exact: true }).selectOption('above')
    await page.getByLabel('Judged', { exact: true }).selectOption('week')
    await page.getByLabel('Using', { exact: true }).selectOption('sum')
    await page.getByLabel('Value (km)', { exact: true }).fill('30')
    await page.getByRole('button', { name: 'Create goal' }).click()

    await expect(page).toHaveURL(/\/goals\/[0-9a-f-]{36}$/, { timeout: SAVE_TIMEOUT_MS })
    await expect(page.getByRole('heading', { level: 1, name: GOAL_TITLE })).toBeVisible()
    expect(await goalRowCounts(owner.id)).toEqual({ goals: 1, measures: 1, targets: 1 })
    await expect(logForm(page, MEASURE).getByLabel('Date', { exact: true })).toHaveValue(today())
    await expect(page.getByText('No entries yet.', { exact: true })).toBeVisible()

    // Example B: both runs today, the goal's first day (earlier days are outside it).
    // "Logged." is asserted on a loaded goal page (the next test): after the
    // builder's client navigation, the refresh can remount the form and drop it.
    await logEntry(page, MEASURE, 8, 1)
    await logEntry(page, MEASURE, 10, 2)
    await expect(page.getByText('18 of 30 km this week', { exact: true })).toBeVisible()

    // A goal started today judges whole Sunday-to-Saturday weeks only: on a
    // Sunday this week is its first and paced (18 of 30 is 60%, on track at
    // f = 0); on any other day it is a leading part-week, shown but not judged.
    const sunday = new Date().getUTCDay() === SUNDAY
    const headline = page.getByRole('progressbar', { name: `${GOAL_TITLE} progress` })
    await expect(headline).toHaveAttribute('aria-valuenow', sunday ? '60' : '0')
    await expect(
      page.getByText(sunday ? 'On track' : 'Upcoming', { exact: true }).first(),
    ).toBeVisible()
    await expect(page.getByText(sunday ? '60% there' : '0% there').first()).toBeVisible()

    const remove = page.getByRole('button', { name: /^Delete 10 km on / })
    const dialog = page.getByRole('alertdialog', { name: 'Delete this entry?' })
    await remove.click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(entries(page, MEASURE)).toHaveCount(1)
    await expect(page.getByText('8 of 30 km this week', { exact: true })).toBeVisible()

    // Editing the one left (#228) moves the week's sum with it.
    await page.getByRole('button', { name: /^Edit 8 km on / }).click()
    const edit = page.getByRole('dialog', { name: 'Edit entry' })
    await edit.getByLabel('Value (km)', { exact: true }).fill('9')
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(edit).toHaveCount(0)
    await expect(entries(page, MEASURE)).toHaveCount(1)
    await expect(page.getByText('9 of 30 km this week', { exact: true })).toBeVisible()

    await page.goto('/goals')
    await expect(page.getByRole('link', { name: GOAL_TITLE })).toBeVisible()
    await expect(page.getByText(`${MEASURE}: 9 of 30 km this week`, { exact: true })).toBeVisible()
  })

  // #277: the Cy fab is fixed bottom right (56px, 24px in) and the log form's
  // Date field is the right column of its first row, so the page must keep them
  // apart where the owner first meets the form.
  test('the Cy fab does not cover the measure log Date field', async ({ page, owner }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const { goalId } = await seedRunningGoal(owner.id, {
      title: SEEDED_TITLE,
      measureName: SEEDED_MEASURE,
      archived: false,
    })
    await open(page, `/goals/${goalId}`, SEEDED_TITLE, 'dark')
    await expect(page.getByRole('button', { name: 'Open Cy' })).toBeVisible()
    await expect(logForm(page, SEEDED_MEASURE).getByLabel('Date', { exact: true })).toBeVisible()
    expect(
      await coveredBy(page, '[data-testid="chat-fab-wrapper"] button', [
        'form[aria-label^="Log "] input[type="date"]',
      ]),
    ).toEqual([])
  })

  test('logs a run with a note, archives the goal, restores it, then deletes it', async ({
    page,
    owner,
  }) => {
    const { goalId } = await seedRunningGoal(owner.id, {
      title: SEEDED_TITLE,
      measureName: SEEDED_MEASURE,
      archived: false,
    })
    await open(page, `/goals/${goalId}`, SEEDED_TITLE, 'dark')
    const seeded = RUNNING_GOAL_ENTRIES.length
    await expect(entries(page, SEEDED_MEASURE)).toHaveCount(seeded)

    const form = logForm(page, SEEDED_MEASURE)
    await form.getByLabel('Note (optional)', { exact: true }).fill('Easy pace')
    await logEntry(page, SEEDED_MEASURE, 5, seeded + 1)
    await expect(form.getByRole('status')).toHaveText('Logged.')
    // Newest first: today's run heads the log with its note; the fields clear.
    await expect(entries(page, SEEDED_MEASURE).first()).toContainText('5 km')
    await expect(entries(page, SEEDED_MEASURE).first()).toContainText('Easy pace')
    await expect(form.getByLabel('Value (km)', { exact: true })).toHaveValue('')
    await expect(form.getByLabel('Note (optional)', { exact: true })).toHaveValue('')

    const archive = await openDialog(page, 'Archive', `Archive “${SEEDED_TITLE}”?`)
    await archive.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()
    await expect(page.getByText('Archived', { exact: true })).toBeVisible()

    await page.goto('/goals')
    await expect(page.getByRole('heading', { name: 'No goals yet' })).toBeVisible()
    const archived = page.getByRole('region', { name: 'Archived' })
    await archived.getByRole('link', { name: SEEDED_TITLE }).click()
    await expect(page.getByRole('heading', { level: 1, name: SEEDED_TITLE })).toBeVisible()

    const restore = await openDialog(page, 'Restore', `Restore “${SEEDED_TITLE}”?`)
    await restore.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Archive', exact: true })).toBeVisible()
    await expect(page.getByText('Archived', { exact: true })).toHaveCount(0)

    const remove = await openDialog(page, 'Delete', `Delete “${SEEDED_TITLE}”?`)
    await remove.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page).toHaveURL(/\/goals$/)
    await expect(page.getByRole('heading', { name: 'No goals yet' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Archived' })).toHaveCount(0)
    // The goal and its targets go; the measure and its entries stay.
    expect(await goalRowCounts(owner.id)).toEqual({ goals: 0, measures: 1, targets: 0 })
    // With entries it is not unused, so nothing offers to delete it.
    await expect(page.getByRole('region', { name: 'Unused measures' })).toHaveCount(0)
  })

  test('deletes a measure nothing uses from the goals page, and only that one', async ({
    page,
    owner,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await seedRunningGoal(owner.id, {
      title: SEEDED_TITLE,
      measureName: SEEDED_MEASURE,
      archived: false,
    })
    await seedUnusedMeasure(owner.id, UNUSED_MEASURE)
    const entriesBefore = await measureEntryCount(owner.id)
    await open(page, '/goals', 'Goals', 'dark')

    const unused = page.getByRole('region', { name: 'Unused measures' })
    await expect(unused.getByRole('listitem')).toHaveText([UNUSED_MEASURE])
    const dialog = await openDialog(page, `Delete ${UNUSED_MEASURE}`, 'Delete this measure?')
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    // The emptied section holds focus and says so; a reload has nothing to list.
    await expect(unused.getByRole('listitem')).toHaveCount(0)
    await expect(unused.getByText('No unused measures left.')).toBeFocused()
    await open(page, '/goals', 'Goals', 'dark')
    await expect(unused).toHaveCount(0)

    const counts = await goalRowCounts(owner.id)
    expect([counts.goals, counts.measures]).toEqual([1, 1])
    expect(await measureEntryCount(owner.id)).toBe(entriesBefore)
  })
})

// Browser axe (WCAG 2.1 AA, contrast included) on all three routes, in both
// themes at both widths, with an active goal (both chart shapes) and an
// archived one. With E2E_SCREENSHOT_DIR set, each view is saved full-page.
for (const [width, viewport] of WIDTHS) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport })

    for (const theme of THEMES) {
      test(`/goals, /goals/new and a goal page pass axe, ${theme} theme`, async ({
        page,
        owner,
      }) => {
        const { goalId } = await seedRunningGoal(owner.id, {
          title: SEEDED_TITLE,
          measureName: SEEDED_MEASURE,
          archived: false,
        })
        await seedRunningGoal(owner.id, {
          title: ARCHIVED_TITLE,
          measureName: 'Base distance',
          archived: true,
        })
        await seedUnusedMeasure(owner.id, UNUSED_MEASURE)
        const views = [
          ['goals', '/goals', 'Goals'],
          ['goals-new', '/goals/new', 'New goal'],
          ['goal', `/goals/${goalId}`, SEEDED_TITLE],
        ] as const
        for (const [name, path, heading] of views) {
          await open(page, path, heading, theme)
          expect(await horizontalOverflow(page), path).toBeLessThanOrEqual(0)
          await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
            timeout: SETTLE_TIMEOUT_MS,
          })
          await shoot(page, `${name}-${width}-${theme}`)
        }
      })
    }

    // The entry dots are zero-length, round-capped lines with a non-scaling
    // stroke in a viewBox stretched by preserveAspectRatio="none": only a real
    // browser shows whether they paint, and paint round rather than stretched.
    test('each-run chart paints every entry as a round dot', async ({ page, owner }) => {
      const { goalId } = await seedRunningGoal(owner.id, {
        title: SEEDED_TITLE,
        measureName: SEEDED_MEASURE,
        archived: false,
      })
      await open(page, `/goals/${goalId}`, SEEDED_TITLE, 'dark')
      const chart = page.getByRole('img', { name: /^Each run chart: / })
      const dots = await dotExtents(page, chart)
      expect(dots).toHaveLength(RUNNING_GOAL_ENTRIES.length)
      for (const dot of dots) {
        expect(dot.painted).toBe(true)
        expect(dot.width).toBeGreaterThanOrEqual(DOT_DIAMETER_PX - DOT_TOLERANCE_PX)
        expect(dot.width).toBeLessThanOrEqual(DOT_DIAMETER_PX + DOT_TOLERANCE_PX)
        expect(Math.abs(dot.width - dot.height)).toBeLessThanOrEqual(1)
      }
    })
  })
}

// The headline's own lines sit a Tailwind `2` apart and its bar a `4` clear of the actions.
const HEADLINE_LINE_GAP_PX = 8
const HEADLINE_BAR_GAP_PX = 16
const WRAPPING_TITLE = 'Morning runs before the spring half marathon'

test('a goal headline has room between its lines and its bar on a phone', async ({
  page,
  owner,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await page.setViewportSize(PHONE)
  const { goalId } = await seedRunningGoal(owner.id, {
    title: WRAPPING_TITLE,
    measureName: SEEDED_MEASURE,
    archived: false,
  })
  await open(page, `/goals/${goalId}`, WRAPPING_TITLE, 'dark')
  const boxOf = async (target: Locator): Promise<{ top: number; bottom: number }> => {
    const box = await target.boundingBox()
    if (box === null) throw new Error('not rendered')
    return { top: box.y, bottom: box.y + box.height }
  }
  const title = await boxOf(page.getByRole('heading', { level: 1, name: WRAPPING_TITLE }))
  const status = await boxOf(page.locator('h1 ~ p').first())
  const actions = await boxOf(page.getByRole('link', { name: 'Edit' }))
  const bar = await boxOf(page.getByRole('progressbar', { name: `${WRAPPING_TITLE} progress` }))
  expect(status.top - title.bottom).toBeGreaterThanOrEqual(HEADLINE_LINE_GAP_PX)
  expect(actions.top - status.bottom).toBeGreaterThanOrEqual(HEADLINE_BAR_GAP_PX)
  expect(bar.top - actions.bottom).toBeGreaterThanOrEqual(HEADLINE_BAR_GAP_PX)
  expect(await horizontalOverflow(page)).toBe(0)
})
