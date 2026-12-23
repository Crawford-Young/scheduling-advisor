import type { Locator } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { createSession, deleteUser, seedGoalsUser, seedRunningGoal } from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'
import { settle } from '../support/settle'

// Phone-width and pointer checks that need real layout: a long unbroken word on
// /goals, the time zone list's height, and 24px hit areas. Nothing here saves.
const PHONE_VIEWPORT = { width: 390, height: 844 }
const MIN_HIT_PX = 24
const LONG_WORD = 'w'.repeat(120)

test.use({ viewport: PHONE_VIEWPORT })

/** Whether a tap `MIN_HIT_PX / 2 - 1` above and below the centre reaches the element. */
async function hasMinimumHitHeight(target: Locator): Promise<boolean> {
  await target.scrollIntoViewIfNeeded()
  return target.evaluate((el, size) => {
    const box = el.getBoundingClientRect()
    const x = box.left + box.width / 2
    const middle = box.top + box.height / 2
    return [middle - size / 2 + 1, middle + size / 2 - 1].every((y) => {
      const hit = document.elementFromPoint(x, y)
      return hit === el || el.contains(hit)
    })
  }, MIN_HIT_PX)
}

test('one long unbroken word does not widen /goals', async ({ page, context, baseURL }) => {
  const user = await seedGoalsUser()
  try {
    await seedRunningGoal(user.id, { title: LONG_WORD, measureName: 'Distance', archived: false })
    await seedRunningGoal(user.id, { title: LONG_WORD, measureName: 'Laps', archived: true })
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: await createSession(user.id),
        url: baseURL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])

    await page.goto('/goals')
    await expect(page.getByRole('heading', { level: 2, name: LONG_WORD })).toBeVisible()
    await settle(page)
    const overflow = await page
      .locator('main')
      .evaluate((main) => main.scrollWidth - main.clientWidth)
    expect(overflow).toBe(0)
  } finally {
    await deleteUser(user.id)
  }
})

test('the time zone list fits the screen and scrolls, and switches take a 24px tap', async ({
  page,
}) => {
  await page.goto('/settings')
  await settle(page)
  const zone = page.getByRole('combobox', { name: 'Time zone' })
  const list = page.getByRole('listbox')
  // A click before hydration does nothing, so retry until the list opens.
  await expect(async () => {
    await zone.click()
    await expect(list).toBeVisible({ timeout: 1_000 })
  }).toPass()
  const box = await list.boundingBox()
  expect(box?.height).toBeLessThanOrEqual(PHONE_VIEWPORT.height)
  const viewport = list.locator('[data-radix-select-viewport]')
  const scrolls = await viewport.evaluate((el) => {
    el.scrollTop = 0
    el.scrollTop = el.scrollHeight
    return el.scrollHeight > el.clientHeight && el.scrollTop > 0
  })
  expect(scrolls).toBe(true)
  await page.keyboard.press('Escape')

  expect(await hasMinimumHitHeight(page.getByRole('switch').first())).toBe(true)
})
