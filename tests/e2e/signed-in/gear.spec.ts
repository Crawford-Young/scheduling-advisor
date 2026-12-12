import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { GEAR_OTHER_LABEL, MAX_GEAR_ITEMS, MAX_GEAR_NAME_LENGTH } from '@/lib/gear'
import { axeViolations } from '../support/axe'
import { settle } from '../support/settle'
import {
  createSession,
  deleteSession,
  deleteUser,
  gearOf,
  giveGearTo,
  seedGear,
  seedGearSeries,
  seedGoalsUser,
  seriesUsesGear,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// My gear on the Me tab, against the real database (#758): one section per
// series marked "Uses gear" (switched in the series edit dialog on /events),
// plus Other. The unique (user, name key) rule, the 50-item cap, the
// owner-bound delete, the marked-series binding and the cascade from `users`
// are all Postgres's doing, so only a spec on Postgres proves them. Each test
// signs in as its own fresh user (first run and sharing setup done), so no test
// reads another's rows; the user is deleted afterwards.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const VIEWPORTS = [PHONE_VIEWPORT, DESKTOP_VIEWPORT] as const
const MIN_TAP_TARGET_PX = 44
// Sub-pixel layout reads 44px as 43.99998.
const EDGE_TOLERANCE_PX = 1
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Invented activities. "Workout" matches an old group's title, so it brings suggestions.
const TRAIL = 'Trail running'
const WORKOUT = 'Workout'
// The filled page's removes (3) plus a field and an Add in each of its two sections.
const MIN_FILLED_CONTROLS = 7
// Other's add field (MyGear's `me-gear-name-` prefix and Other's key).
const OTHER_FIELD_ID = 'me-gear-name-other'
// The longest name the table takes: the chip must still fit a phone.
const LONGEST_NAME = 'Adjustable'.padEnd(MAX_GEAR_NAME_LENGTH, ' dumbbell rack')

test.use({ timezoneId: E2E_TIMEZONE })

let userId: string | null = null
let sessionToken: string | null = null
const extraUserIds: string[] = []

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  userId = (await seedGoalsUser()).id
  sessionToken = await signIn(context, baseURL, userId)
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  for (const id of [userId, ...extraUserIds.splice(0)]) {
    if (id !== null) await deleteUser(id)
  }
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

/** A marked "Workout" series holding `names` (oldest first), plus `otherNames` under Other. */
async function seedFilled(
  names: readonly string[],
  otherNames: readonly string[] = [],
): Promise<string> {
  const seriesId = await seedGearSeries(me(), WORKOUT, true)
  await seedGear(me(), [
    ...names.map((name) => ({ name, seriesId })),
    ...otherNames.map((name) => ({ name })),
  ])
  return seriesId
}

function gear(page: Page): Locator {
  return page.getByRole('region', { name: 'My gear' })
}

/** One activity's section (or Other's): a group named by its heading. */
function section(page: Page, title: string): Locator {
  return gear(page).getByRole('group', { name: title, exact: true })
}

function field(page: Page, title: string): Locator {
  return gear(page).getByRole('textbox', { name: `Add to ${title}`, exact: true })
}

/**
 * Waits until React has attached its handlers to every element `selector`
 * matches (at least one): a press on a client component before hydration is lost.
 */
async function hydrated(page: Page, selector: string): Promise<void> {
  await page.waitForFunction(
    (css) => {
      const found = [...document.querySelectorAll(css)]
      return (
        found.length > 0 &&
        found.every((element) => Object.keys(element).some((key) => key.startsWith('__reactProps')))
      )
    },
    selector,
    { timeout: SETTLE_TIMEOUT_MS },
  )
}

async function openMe(page: Page): Promise<void> {
  await page.goto('/me')
  await expect(gear(page).getByRole('heading', { level: 2, name: 'My gear' })).toBeVisible()
  // Other's field is always rendered.
  await hydrated(page, `#${OTHER_FIELD_ID}`)
  await settle(page)
}

async function addTyped(page: Page, text: string, title: string): Promise<void> {
  await field(page, title).fill(text)
  await gear(page)
    .getByRole('button', { name: `Add to ${title}`, exact: true })
    .click()
}

/** Opens the series' edit dialog from its row on /events, once hydration has made the row live. */
async function openSeriesEdit(page: Page, title: string): Promise<Locator> {
  await page.goto('/events')
  await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible()
  const label = `Edit series: ${title}`
  await hydrated(page, `button[aria-label="${label}"]`)
  await page.getByRole('button', { name: label }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit event' })
  await expect(dialog).toBeVisible()
  return dialog
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth)
  const mainOverflow = await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(mainOverflow).toBeLessThanOrEqual(0)
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('marking a series "Uses gear" on /events gives it a section to add to, beside Other', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const seriesId = await seedGearSeries(me(), TRAIL, false)
      await openMe(page)
      await expect(section(page, TRAIL)).toHaveCount(0)
      await expect(
        gear(page).getByText(
          'Turn on "Uses gear" for a habit or series to give it a section here.',
        ),
      ).toBeVisible()

      const dialog = await openSeriesEdit(page, TRAIL)
      const usesGear = dialog.getByRole('switch', { name: 'Uses gear' })
      await expect(usesGear).not.toBeChecked()
      await usesGear.click()
      await expect(usesGear).toBeChecked()
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(dialog).toBeHidden({ timeout: SETTLE_TIMEOUT_MS })
      expect(await seriesUsesGear(seriesId)).toBe(true)

      await openMe(page)
      await expect(section(page, TRAIL).getByRole('heading', { level: 3 })).toHaveText(TRAIL)
      await expect(section(page, TRAIL).getByText('Nothing yet')).toBeVisible()

      await addTyped(page, '  Head   Lamp ', TRAIL)
      await expect(section(page, TRAIL).getByText('Head Lamp', { exact: true })).toBeVisible()
      await expect(gear(page).getByRole('status')).toHaveText(`Added Head Lamp to ${TRAIL}`)
      await addTyped(page, 'Water bottle', GEAR_OTHER_LABEL)
      await expect(gear(page).getByRole('status')).toHaveText('Added Water bottle to Other')
      // Stored cleaned, with the lower-cased key, filed under the series or none.
      expect(await gearOf(me())).toMatchObject([
        { name: 'Head Lamp', nameKey: 'head lamp', seriesId },
        { name: 'Water bottle', nameKey: 'water bottle', seriesId: null },
      ])

      await page.reload()
      await expect(section(page, TRAIL).getByText('Head Lamp', { exact: true })).toBeVisible()
      await expect(
        section(page, GEAR_OTHER_LABEL).getByText('Water bottle', { exact: true }),
      ).toBeVisible()

      // One name, one row: the refusal names the section the item is shown in.
      await addTyped(page, ' water BOTTLE', TRAIL)
      await expect(section(page, TRAIL).getByRole('alert')).toHaveText(
        'Already in your gear, under Other',
      )

      await gear(page).getByRole('button', { name: 'Remove Head Lamp' }).click()
      await expect(gear(page).getByRole('status')).toHaveText('Removed Head Lamp')
      await expect(gear(page).getByRole('button', { name: 'Remove Water bottle' })).toBeFocused()
      expect((await gearOf(me())).map((row) => row.name)).toEqual(['Water bottle'])

      await page.reload()
      await expect(gear(page).getByRole('button', { name: 'Remove Head Lamp' })).toHaveCount(0)
      await expect(section(page, TRAIL).getByText('Nothing yet')).toBeVisible()
    })

    test('the section fits the width and every gear control is 44px tall', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await seedFilled(['Bench', LONGEST_NAME], ['Standing desk'])
      await openMe(page)
      await expect(gear(page).getByRole('button', { name: `Remove ${LONGEST_NAME}` })).toBeVisible()
      await expectNoHorizontalOverflow(page)

      const controls = [
        ...(await gear(page).getByRole('button').all()),
        ...(await gear(page).getByRole('textbox').all()),
      ]
      // Three removes, the Workout suggestions, and a field and an Add per section.
      expect(controls.length).toBeGreaterThan(MIN_FILLED_CONTROLS)
      for (const control of controls) {
        const box = await control.boundingBox()
        expect(box?.height ?? 0, String(control)).toBeGreaterThanOrEqual(
          MIN_TAP_TARGET_PX - EDGE_TOLERANCE_PX,
        )
        // A chip never runs past the section's edge.
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(viewport.width)
      }
    })

    for (const theme of THEMES) {
      test(`/me with a marked section, items and a refusal showing has no WCAG AA axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await seedFilled(['Bench', 'Kettlebell'], ['Standing desk'])
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openMe(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(section(page, WORKOUT).getByText('Bench', { exact: true })).toBeVisible()
        await addTyped(page, 'bench', GEAR_OTHER_LABEL)
        await expect(section(page, GEAR_OTHER_LABEL).getByRole('alert')).toHaveText(
          'Already in your gear, under Workout',
        )
        // Retried briefly: an element still mid reveal-fade reads as low contrast.
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })

      test(`the series edit dialog with "Uses gear" showing has no WCAG AA axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await seedGearSeries(me(), TRAIL, true)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        const dialog = await openSeriesEdit(page, TRAIL)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        const usesGear = dialog.getByRole('switch', { name: 'Uses gear' })
        await usesGear.scrollIntoViewIfNeeded()
        await expect(usesGear).toBeChecked()
        await expect(usesGear).toHaveAccessibleDescription(
          'Gives it its own section in My gear, on Me.',
        )
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('adds a suggestion, and refuses a name already listed in any case or spacing, naming its section', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const seriesId = await seedFilled(['Bench'])
    await openMe(page)

    await section(page, WORKOUT).getByRole('button', { name: 'Add dumbbells to Workout' }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Added Dumbbells to Workout')
    await expect(gear(page).getByRole('button', { name: 'Add dumbbells to Workout' })).toHaveCount(
      0,
    )

    // The page knows this one, so the form refuses it before any save.
    await addTyped(page, '  BENCH ', GEAR_OTHER_LABEL)
    await expect(section(page, GEAR_OTHER_LABEL).getByRole('alert')).toHaveText(
      'Already in your gear, under Workout',
    )

    // The page has not seen this one (added elsewhere since it loaded), so the
    // table's unique (user, name key) rule is what refuses it.
    await seedGear(me(), [{ name: 'Kettlebell' }])
    await addTyped(page, ' kettleBELL  ', WORKOUT)
    await expect(section(page, WORKOUT).getByRole('alert')).toHaveText(
      'Already in your gear, under Other',
    )
    await expect(gear(page).getByRole('button', { name: /^Remove kettlebell$/i })).toHaveCount(0)
    await expect(field(page, WORKOUT)).toHaveValue(' kettleBELL  ')

    // The same words are already on screen from the typed add above, so they prove nothing
    // about this click. Starting an add clears the alert (the old node is detached at once)
    // and nothing client-side refuses a suggestion, so a NEW alert node with these words can
    // only be the save's own refusal, answered by the server.
    const staleAlert = await gear(page).getByRole('alert').elementHandle()
    if (staleAlert === null) throw new Error('The earlier refusal is not showing')
    await gear(page).getByRole('button', { name: 'Add kettlebell to Workout' }).click()
    await expect(async () =>
      expect(await staleAlert.evaluate((n) => n.isConnected)).toBe(false),
    ).toPass({ timeout: SETTLE_TIMEOUT_MS })
    await expect(section(page, WORKOUT).getByRole('alert')).toHaveText(
      'Already in your gear, under Other',
    )
    expect((await gearOf(me())).map((row) => [row.name, row.seriesId])).toEqual([
      ['Bench', seriesId],
      ['Dumbbells', seriesId],
      ['Kettlebell', null],
    ])
  })

  test(`refuses item ${MAX_GEAR_ITEMS + 1} with the cap message`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await seedGear(
      me(),
      Array.from({ length: MAX_GEAR_ITEMS }, (_, index) => ({ name: `Plate ${index + 1}` })),
    )
    await openMe(page)
    await expect(gear(page).getByRole('button', { name: /^Remove Plate / })).toHaveCount(
      MAX_GEAR_ITEMS,
    )

    await addTyped(page, 'One more', GEAR_OTHER_LABEL)
    await expect(gear(page).getByRole('alert')).toHaveText(
      `You can list up to ${MAX_GEAR_ITEMS} items`,
    )
    await expect(gear(page).getByRole('button', { name: 'Remove One more' })).toHaveCount(0)
    expect(await gearOf(me())).toHaveLength(MAX_GEAR_ITEMS)

    // Room again after a remove.
    await gear(page).getByRole('button', { name: 'Remove Plate 1', exact: true }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Removed Plate 1')
    await gear(page).getByRole('button', { name: 'Add to Other', exact: true }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Added One more to Other')
    expect(await gearOf(me())).toHaveLength(MAX_GEAR_ITEMS)
  })

  test("removing with another person's row id deletes nothing", async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const [rowId] = await seedGear(me(), [{ name: 'Rowing machine' }])
    if (rowId === undefined) throw new Error('seedGear returned no id')
    await openMe(page)
    await expect(gear(page).getByRole('button', { name: 'Remove Rowing machine' })).toBeVisible()

    // The loaded page still holds the id; the row now belongs to someone else.
    const other = (await seedGoalsUser()).id
    extraUserIds.push(other)
    await giveGearTo(rowId, other)

    await gear(page).getByRole('button', { name: 'Remove Rowing machine' }).click()
    // The action answers as a quiet success, having matched no row of the caller's.
    await expect(gear(page).getByRole('status')).toHaveText('Removed Rowing machine')
    expect((await gearOf(other)).map((row) => row.id)).toEqual([rowId])
  })

  test("deleting a user removes their gear, and nobody else's", async () => {
    const other = (await seedGoalsUser()).id
    extraUserIds.push(other)
    await seedFilled(['Bench', 'Kettlebell'], ['Standing desk'])
    await seedGear(other, [{ name: 'Bench' }])
    expect(await gearOf(me())).toHaveLength(3)

    await deleteUser(me())
    expect(await gearOf(me())).toEqual([])
    expect((await gearOf(other)).map((row) => row.name)).toEqual(['Bench'])
  })
})
