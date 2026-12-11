import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { MAX_GEAR_ITEMS, MAX_GEAR_NAME_LENGTH } from '@/lib/gear'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  gearOf,
  giveGearTo,
  seedGear,
  seedGoalsUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// My gear on the Me tab, against the real database: the unique (user, name
// key) rule, the 50-item cap, the owner-bound delete and the cascade from
// `users` are all Postgres's doing, so only a spec on Postgres proves them.
// Each test signs in as its own fresh user (first run and sharing setup done),
// so no test reads another's rows; the user is deleted afterwards.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const MIN_TAP_TARGET_PX = 44
// Sub-pixel layout reads 44px as 43.99998.
const EDGE_TOLERANCE_PX = 1
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// The longest name the table takes: the chip must still fit a phone.
const LONGEST_NAME = 'Adjustable'.padEnd(MAX_GEAR_NAME_LENGTH, ' dumbbell rack')
const FILLED = [
  { name: 'Bench', group: 'workout' },
  { name: LONGEST_NAME, group: 'workout' },
  { name: 'Yoga mat', group: 'stretch' },
  { name: 'Standing desk', group: 'code' },
] as const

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

function gear(page: Page): Locator {
  return page.getByRole('region', { name: 'My gear' })
}

function group(page: Page, name: string): Locator {
  return gear(page).getByRole('list', { name })
}

async function openMe(page: Page): Promise<void> {
  await page.goto('/me')
  await expect(gear(page).getByRole('heading', { level: 2, name: 'My gear' })).toBeVisible()
  // The section is a client component: a live trigger means hydration is done.
  await expect(gear(page).getByRole('combobox', { name: 'Group' })).toBeEnabled()
}

async function addTyped(page: Page, text: string, groupLabel?: string): Promise<void> {
  if (groupLabel !== undefined) {
    await gear(page).getByRole('combobox', { name: 'Group' }).click()
    await page.getByRole('option', { name: groupLabel }).click()
  }
  await gear(page).getByRole('textbox', { name: 'Add gear' }).fill(text)
  await gear(page).getByRole('button', { name: 'Add', exact: true }).click()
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

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('adds by typing and by suggestion, keeps both over a reload, and removes', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openMe(page)
    await expect(gear(page).getByText('Add the equipment you have.')).toBeVisible()

    await addTyped(page, '  Pull-Up   Bar ')
    await expect(group(page, 'Workout').getByText('Pull-Up Bar', { exact: true })).toBeVisible()
    await expect(gear(page).getByRole('status')).toHaveText('Added Pull-Up Bar to Workout')
    // Stored cleaned, with the lower-cased key; and the matching suggestion is no longer offered.
    expect(await gearOf(me())).toMatchObject([
      { name: 'Pull-Up Bar', nameKey: 'pull-up bar', group: 'workout' },
    ])
    await expect(
      gear(page).getByRole('button', { name: 'Add pull-up bar to Workout' }),
    ).toHaveCount(0)

    await gear(page).getByRole('button', { name: 'Add yoga mat to Stretch' }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Added Yoga mat to Stretch')
    await expect(gear(page).getByRole('button', { name: 'Add yoga mat to Stretch' })).toHaveCount(0)
    expect((await gearOf(me())).map((row) => [row.name, row.group])).toEqual([
      ['Pull-Up Bar', 'workout'],
      ['Yoga mat', 'stretch'],
    ])

    await page.reload()
    await expect(gear(page).getByRole('combobox', { name: 'Group' })).toBeEnabled()
    await expect(group(page, 'Workout').getByText('Pull-Up Bar', { exact: true })).toBeVisible()
    await expect(group(page, 'Stretch').getByText('Yoga mat', { exact: true })).toBeVisible()

    await gear(page).getByRole('button', { name: 'Remove Pull-Up Bar' }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Removed Pull-Up Bar')
    await expect(gear(page).getByRole('button', { name: 'Remove Yoga mat' })).toBeFocused()
    expect((await gearOf(me())).map((row) => row.name)).toEqual(['Yoga mat'])

    await page.reload()
    await expect(gear(page).getByRole('combobox', { name: 'Group' })).toBeEnabled()
    await expect(gear(page).getByRole('button', { name: 'Remove Pull-Up Bar' })).toHaveCount(0)
    await expect(
      gear(page).getByRole('button', { name: 'Add pull-up bar to Workout' }),
    ).toBeVisible()
    await expect(gear(page).getByRole('button', { name: 'Remove Yoga mat' })).toBeVisible()
  })

  test('refuses a name already listed, whatever its case, spacing or group, naming where it is', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await seedGear(me(), [{ name: 'Bench', group: 'workout' }])
    await openMe(page)

    // The page knows this one, so the form refuses it before any save.
    await addTyped(page, '  BENCH ', 'Other')
    await expect(gear(page).getByRole('alert')).toHaveText('Already in your gear, under Workout')

    // The page has not seen this one (added elsewhere since it loaded), so the
    // table's unique (user, name key) rule is what refuses it.
    await seedGear(me(), [{ name: 'Kettlebell', group: 'stretch' }])
    await addTyped(page, ' kettleBELL  ')
    await expect(gear(page).getByRole('alert')).toHaveText('Already in your gear, under Stretch')
    await expect(gear(page).getByRole('button', { name: /^Remove kettlebell$/i })).toHaveCount(0)
    await expect(gear(page).getByRole('textbox', { name: 'Add gear' })).toHaveValue(' kettleBELL  ')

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
    await expect(gear(page).getByRole('alert')).toHaveText('Already in your gear, under Stretch')
    expect((await gearOf(me())).map((row) => [row.name, row.group])).toEqual([
      ['Bench', 'workout'],
      ['Kettlebell', 'stretch'],
    ])
  })

  test(`refuses item ${MAX_GEAR_ITEMS + 1} with the cap message`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await seedGear(
      me(),
      Array.from({ length: MAX_GEAR_ITEMS }, (_, index) => ({
        name: `Plate ${index + 1}`,
        group: 'other' as const,
      })),
    )
    await openMe(page)
    await expect(gear(page).getByRole('button', { name: /^Remove Plate / })).toHaveCount(
      MAX_GEAR_ITEMS,
    )

    await addTyped(page, 'One more')
    await expect(gear(page).getByRole('alert')).toHaveText(
      `You can list up to ${MAX_GEAR_ITEMS} items`,
    )
    await expect(gear(page).getByRole('button', { name: 'Remove One more' })).toHaveCount(0)
    expect(await gearOf(me())).toHaveLength(MAX_GEAR_ITEMS)

    // Room again after a remove.
    await gear(page).getByRole('button', { name: 'Remove Plate 1', exact: true }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Removed Plate 1')
    await gear(page).getByRole('button', { name: 'Add', exact: true }).click()
    await expect(gear(page).getByRole('status')).toHaveText('Added One more to Other')
    expect(await gearOf(me())).toHaveLength(MAX_GEAR_ITEMS)
  })

  test("removing with another person's row id deletes nothing", async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const [rowId] = await seedGear(me(), [{ name: 'Rowing machine', group: 'workout' }])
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
    await seedGear(me(), FILLED)
    await seedGear(other, [{ name: 'Bench', group: 'workout' }])
    expect(await gearOf(me())).toHaveLength(FILLED.length)

    await deleteUser(me())
    expect(await gearOf(me())).toEqual([])
    expect((await gearOf(other)).map((row) => row.name)).toEqual(['Bench'])
  })
})

for (const viewport of [PHONE_VIEWPORT, DESKTOP_VIEWPORT]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('the section fits the width and every gear control is 44px tall', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await seedGear(me(), FILLED)
      await openMe(page)
      await expect(gear(page).getByRole('button', { name: `Remove ${LONGEST_NAME}` })).toBeVisible()
      await expectNoHorizontalOverflow(page)

      const controls = [
        ...(await gear(page).getByRole('button').all()),
        gear(page).getByRole('combobox', { name: 'Group' }),
        gear(page).getByRole('textbox', { name: 'Add gear' }),
      ]
      expect(controls.length).toBeGreaterThan(FILLED.length)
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
      test(`/me with gear listed and a refusal showing has no WCAG AA axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await seedGear(me(), FILLED)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openMe(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await addTyped(page, 'bench')
        await expect(gear(page).getByRole('alert')).toHaveText(
          'Already in your gear, under Workout',
        )
        // Retried briefly: an element still mid reveal-fade reads as low contrast.
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}
