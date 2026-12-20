import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'
import { axeViolations } from '../support/axe'
import {
  REFLECTION_EVENT_TITLES,
  REFLECTION_SESSION_RESULTS,
  checkInsOf,
  createSession,
  deleteUser,
  grantCredits,
  seedReflectionUser,
  type ReflectionUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#29, against the real database: the "Today" check-in on its own
// page, /check-in (#804). Every test signs in as its OWN fresh user (seedReflectionUser:
// three events today, the last with a detailed session check-in, the reading
// block untracked), so the seeded user other specs read is never touched;
// deleting the user cascades.
const THEMES = ['light', 'dark'] as const
const COLD_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const { walk: WALK, read: READ, gym: GYM } = REFLECTION_EVENT_TITLES

test.use({ timezoneId: E2E_TIMEZONE })

async function signIn(
  context: BrowserContext,
  baseURL: string | undefined,
  theme?: (typeof THEMES)[number],
): Promise<ReflectionUser> {
  const user = await seedReflectionUser()
  const token = await createSession(user.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  if (theme !== undefined) {
    await context.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  return user
}

/** The Did / Didn't list's disclosure; its name is the counts (#800). */
function answersToggle(page: Page) {
  return page.getByRole('button', {
    name: /^Did(?: \d+ · Didn't \d+| \/ Didn't · none answered yet)$/,
  })
}

/** Opens the list when it is collapsed, retrying a click that landed before hydration. */
async function expandAnswers(page: Page): Promise<void> {
  const toggle = answersToggle(page)
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
}

async function openToday(page: Page): Promise<void> {
  await page.goto('/check-in')
  await expect(page.getByRole('heading', { level: 2, name: /^Today · / })).toBeVisible()
  await expandAnswers(page)
  await expect(page.getByText(WALK, { exact: true })).toBeVisible()
  // #798: the day check-in lists tracked events only; the reading block is not.
  await expect(page.getByText(READ, { exact: true })).toHaveCount(0)
  await expect(page.getByRole('radiogroup', { name: `Did you do it? ${READ}` })).toHaveCount(0)
}

function choice(page: Page, title: string, label: 'Did' | "Didn't") {
  return page
    .getByRole('radiogroup', { name: `Did you do it? ${title}` })
    .getByRole('radio', { name: label, exact: true })
}

async function save(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save check-in' }).click()
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toBeEmpty()
}

test.describe('day check-in', () => {
  test.beforeEach(() => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    test.setTimeout(COLD_TIMEOUT_MS)
  })

  test('saves, saves again over the same rows, keeps the note, leaves the session alone', async ({
    page,
    context,
    baseURL,
  }) => {
    const user = await signIn(context, baseURL)
    try {
      await openToday(page)
      await expect(page.getByText('Not saved yet.', { exact: true })).toBeVisible()
      // The session check-in is read-only here.
      await expect(page.getByRole('radiogroup', { name: `Did you do it? ${GYM}` })).toHaveCount(0)
      await expect(page.getByRole('link', { name: `Session check-in, ${GYM}` })).toHaveAttribute(
        'href',
        `/sessions/${user.gymId}`,
      )

      await choice(page, WALK, 'Did').click()
      await page.getByRole('button', { name: `Add a note, ${WALK}` }).click()
      await page.getByLabel(`Note, ${WALK}`, { exact: true }).fill('Around the block')
      await save(page)

      const first = await checkInsOf(user.id)
      expect(first).toEqual([
        {
          id: expect.any(String),
          eventId: user.walkId,
          routeId: null,
          results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'done', note: 'Around the block' }],
        },
        {
          id: expect.any(String),
          eventId: user.gymId,
          routeId: 'main',
          results: [...REFLECTION_SESSION_RESULTS],
        },
      ])

      // A second save updates the same rows in place (the upsert), never adds.
      await choice(page, WALK, "Didn't").click()
      await expect(page.getByText('Not saved yet.', { exact: true })).toBeVisible()
      await page.getByLabel(`Note, ${WALK}`, { exact: true }).fill('Rained, stayed in')
      await save(page)

      const second = await checkInsOf(user.id)
      expect(second.map((row) => row.id)).toEqual(first.map((row) => row.id))
      expect(second[0]!.results).toEqual([
        { itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped', note: 'Rained, stayed in' },
      ])
      expect(second[1]).toEqual(first[1])

      // Reloaded, the day reads back as saved, the note open with its text.
      await openToday(page)
      await expect(choice(page, WALK, "Didn't")).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByLabel(`Note, ${WALK}`, { exact: true })).toHaveValue(
        'Rained, stayed in',
      )
      await expect(page.getByText('Saved.', { exact: true })).toBeVisible()
    } finally {
      await deleteUser(user.id)
    }
  })

  test('starts collapsed with the counts, and remembers expanding across a reload (#800)', async ({
    page,
    context,
    baseURL,
  }) => {
    const user = await signIn(context, baseURL)
    try {
      await page.goto('/check-in')
      const toggle = answersToggle(page)
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(toggle).toHaveText("Did 1 · Didn't 0")
      await expect(page.getByText(WALK, { exact: true })).toBeHidden()
      await expandAnswers(page)
      await expect(page.getByText(WALK, { exact: true })).toBeVisible()
      await choice(page, WALK, "Didn't").click()
      await expect(toggle).toHaveText("Did 1 · Didn't 1")

      await page.reload()
      await expect(answersToggle(page)).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByText(WALK, { exact: true })).toBeVisible()

      await answersToggle(page).click()
      await page.reload()
      await expect(answersToggle(page)).toHaveAttribute('aria-expanded', 'false')
    } finally {
      await deleteUser(user.id)
    }
  })

  test('hides "Talk it through with Cy" without tokens', async ({ page, context, baseURL }) => {
    const user = await signIn(context, baseURL)
    try {
      await openToday(page)
      await expect(page.getByRole('button', { name: 'Save check-in' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Talk it through with Cy' })).toHaveCount(0)
    } finally {
      await deleteUser(user.id)
    }
  })

  test('with tokens, saves first and opens a chat seeded with the day', async ({
    page,
    context,
    baseURL,
  }) => {
    const user = await signIn(context, baseURL)
    try {
      await grantCredits(user.id)
      await openToday(page)
      await choice(page, WALK, 'Did').click()
      await page.getByRole('button', { name: 'Talk it through with Cy' }).click()
      await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}\?seed=day$/)
      // Seeded in the composer, not sent: the user sends it (and pays) themselves.
      const composer = page.getByRole('textbox', { name: 'Message Cy' })
      await expect(composer).toHaveValue(/^Here is how my day went \(/)
      await expect(composer).toHaveValue(new RegExp(`${WALK}: did it\\.`))
      await expect(composer).not.toHaveValue(new RegExp(READ))
      const stored = await checkInsOf(user.id)
      expect(stored.find((row) => row.eventId === user.walkId)?.results).toEqual([
        { itemId: WHOLE_EVENT_ITEM_ID, status: 'done' },
      ])
    } finally {
      await deleteUser(user.id)
    }
  })

  for (const theme of THEMES) {
    test(`has no WCAG AA axe violations in the ${theme} theme`, async ({
      page,
      context,
      baseURL,
    }) => {
      const user = await signIn(context, baseURL, theme)
      try {
        await grantCredits(user.id)
        await openToday(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await choice(page, WALK, 'Did').click()
        await page.getByRole('button', { name: `Add a note, ${WALK}` }).click()
        await expect(page.getByLabel(`Note, ${WALK}`, { exact: true })).toBeVisible()
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      } finally {
        await deleteUser(user.id)
      }
    })
  }
})
