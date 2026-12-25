import { axeViolations } from '../support/axe'
import { test, expect } from '../support/signed-in'
import { executeRaw, PROFILE_FIXTURE_USER, seedProfileFixtures } from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'
import { openAfterFirstLoad } from '../support/first-load'

// #151: the read-only week view on /u/[username] against the real database. The
// seeded profile has a public, a busy and a private event on the seeded day, so
// the page must show the first two (the busy one as "Busy"), never the third,
// and stepping to another week must refetch: the grid and its events move together.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const PROFILE = `/u/${PROFILE_FIXTURE_USER.username}`
const PUBLIC_TITLE = 'E2E public run'
const BUSY_TITLE = 'E2E busy meeting'
const PRIVATE_TITLE = 'E2E private appointment'
const EMPTY_WEEK_TITLE = 'Nothing shared this week'
const WEEK_PARAM = /[?&]week=\d{4}-\d{2}-\d{2}(?:&|$)/

// A second member whose event carries a long shared exercise plan: its popover
// body is taller than the viewport, so the keyboard must be able to scroll it.
const PLAN_USER = 'e2e_long_plan'
const PLAN_TITLE = 'E2E shared leg day'
const PLAN_DETAILS = JSON.stringify([
  {
    id: 'e1',
    kind: 'exercise',
    shared: true,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: ['Squat', 'Lunge', 'Hinge', 'Bridge', 'Calf raise', 'Plank'].map((name) => ({
            id: name,
            name,
            dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
            cues: ['Brace your middle', 'Move slowly and keep your heels down'],
          })),
        },
      ],
    },
  },
])
const POPOVER_SIZES = [
  { width: 1280, height: 860 },
  { width: 390, height: 844 },
] as const

async function seedLongPlan(): Promise<void> {
  await executeRaw(
    `insert into users (id, email, name, username)
     values ('${PLAN_USER}', '${PLAN_USER}@example.test', 'Casey Example', '${PLAN_USER}')
     on conflict do nothing`,
  )
  // Noon UTC today, moved on each run so it stays in the current week.
  await executeRaw(
    `insert into events (id, user_id, title, start_at, end_at, visibility, location,
       location_visible, description, description_visible, details)
     values ('00000000-0000-4000-8000-00000000b101', '${PLAN_USER}', '${PLAN_TITLE}',
       date_trunc('day', now() at time zone 'utc') at time zone 'utc' + interval '12 hours',
       date_trunc('day', now() at time zone 'utc') at time zone 'utc' + interval '13 hours',
       'public', 'Oak Street Gym', true,
       'Lower body, week three. Keep the rests short and log every set.',
       true,
       '${PLAN_DETAILS}'::jsonb)
     on conflict (id) do update set start_at = excluded.start_at, end_at = excluded.end_at`,
  )
}

test.use({ viewport: DESKTOP_VIEWPORT })

test.beforeAll(async () => {
  if (!SIGNED_IN_ENABLED) return
  await seedProfileFixtures()
  await seedLongPlan()
})

test('shows what the viewer may see this week, and moves with the week arrows', async ({
  page,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await openAfterFirstLoad(page, PROFILE)
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()

  // The public row shows in full, the busy one only as "Busy", the private one never.
  await expect(page.getByText(PUBLIC_TITLE).first()).toBeVisible()
  await expect(page.getByText('Busy', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(BUSY_TITLE)).toHaveCount(0)
  await expect(page.getByText(PRIVATE_TITLE)).toHaveCount(0)
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toHaveCount(0)

  // Next week carries no shared events: the URL, the grid and the empty note all follow.
  await page.getByRole('button', { name: 'Next week', exact: true }).click()
  await expect(page).toHaveURL(WEEK_PARAM, { timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(PUBLIC_TITLE)).toHaveCount(0)

  // Back to this week: the events return.
  await page.getByRole('button', { name: 'Previous week', exact: true }).click()
  await expect(page.getByText(PUBLIC_TITLE).first()).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText(EMPTY_WEEK_TITLE)).toHaveCount(0)
  await expect(page.getByText(PRIVATE_TITLE)).toHaveCount(0)
})

for (const theme of ['dark', 'light'] as const) {
  for (const viewport of POPOVER_SIZES) {
    test(`a long shared plan scrolls by keyboard (${theme}, ${viewport.width})`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.setViewportSize(viewport)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.addInitScript((value) => localStorage.setItem('theme', value), theme)
      await openAfterFirstLoad(page, `/u/${PLAN_USER}`)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

      const chip = page.getByRole('button', { name: new RegExp(`^${PLAN_TITLE}`) })
      await chip.focus()
      await page.keyboard.press('Enter')
      const popover = page.getByRole('dialog', { name: PLAN_TITLE })
      const region = popover.getByRole('region', { name: 'Shared details' })
      await expect(region).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
      // The popover may focus its own box on open; one Tab then reaches the region.
      if (!(await region.evaluate((el) => el === document.activeElement))) {
        await page.keyboard.press('Tab')
      }
      await expect(region).toBeFocused()
      await expect(popover.getByText('Lower body, week three.')).toBeVisible()

      // The whole popover is on screen and only the region scrolls.
      const box = (await popover.boundingBox())!
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
      expect(await popover.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0)

      const scrollTop = (): Promise<number> => region.evaluate((el) => el.scrollTop)
      await page.keyboard.press('ArrowDown')
      await expect.poll(scrollTop).toBeGreaterThan(0)
      const afterArrow = await scrollTop()
      await page.keyboard.press('PageDown')
      await expect.poll(scrollTop).toBeGreaterThan(afterArrow)

      expect(await axeViolations(page)).toEqual([])
    })
  }
}
