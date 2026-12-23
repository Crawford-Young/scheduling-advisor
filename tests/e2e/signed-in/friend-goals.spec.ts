import type { BrowserContext, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  MILESTONE_GOAL,
  createSession,
  deleteSession,
  deleteUser,
  executeRaw,
  firstRunState,
  goalShareLevel,
  seedGoalsUser,
  seedMilestoneGoal,
  seedTimedEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#39 slice 5 against the real database: an accepted friend sees a
// goal the owner shares as progress, as its four fields only, on the owner's
// profile; a stranger sees no Goals section at all. Each test seeds its OWN
// three fresh users (seedGoalsUser), so no shared row changes, and swaps the
// session cookie to view the page as one of them.
interface Person {
  readonly id: string
  readonly token: string
}

interface People {
  readonly owner: Person
  readonly friend: Person
  readonly stranger: Person
  /** The owner's profile path. */
  readonly profile: string
}

const OWNER_NAME = 'Maya Rivera'
const SHARED_TITLE = 'Run a half marathon'
const SHARED_MEASURE = 'Race km'
const PRIVATE_TITLE = 'Swim a mile'
const PRIVATE_MEASURE = 'Swim km'
// Fixed and far ahead, so the shown date never depends on the run's day or zone.
const TARGET_DATE = '2099-06-15'
const TARGET_DATE_TEXT = 'Target date: Jun 15, 2099'
const CHECKPOINT_DUE_ON = '2099-06-01'
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000

async function seedPerson(): Promise<Person> {
  const { id } = await seedGoalsUser()
  return { id, token: await createSession(id) }
}

const test = base.extend<{ readonly people: People }>({
  timezoneId: E2E_TIMEZONE,
  people: [
    async ({ context }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const [owner, friend, stranger] = await Promise.all([
        seedPerson(),
        seedPerson(),
        seedPerson(),
      ])
      await executeRaw(
        `INSERT INTO friendships (requester_id, addressee_id, status) VALUES ('${friend.id}', '${owner.id}', 'accepted')`,
      )
      const { username } = await firstRunState(owner.id)
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use({ owner, friend, stranger, profile: `/u/${username}` })
      for (const person of [owner, friend, stranger]) {
        await deleteSession(person.token)
        await deleteUser(person.id)
      }
    },
    { auto: true },
  ],
})

/**
 * Replaces the context's session cookie, so the next request is `person`'s.
 * Leaves the open page first: the proxy sends the session cookie back on every
 * protected response, so one still on its way to the last person's page (the
 * shell's reminders, a refresh) would sign the context back in as them.
 */
async function signInAs(context: BrowserContext, baseURL: string, person: Person): Promise<void> {
  for (const page of context.pages()) await page.goto('about:blank')
  await context.clearCookies()
  await context.addCookies([
    { name: SESSION_COOKIE, value: person.token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
}

/**
 * A milestone through the app's own create batch whose done event (the race)
 * is completed, so it reads Achieved at 100% whatever day the run lands on.
 */
async function seedAchievedMilestone(ownerId: string, shared: boolean): Promise<string> {
  const { goalId } = await seedMilestoneGoal(ownerId, {
    title: SHARED_TITLE,
    measureName: SHARED_MEASURE,
    targetDate: TARGET_DATE,
    checkpointDueOn: CHECKPOINT_DUE_ON,
  })
  const raceStart = new Date(Date.now() - DAY_MS)
  const raceId = await seedTimedEvent(
    ownerId,
    'Half marathon',
    raceStart,
    new Date(raceStart.getTime() + 2 * HOUR_MS),
  )
  await executeRaw(`UPDATE events SET status = 'completed' WHERE id = '${raceId}'`)
  await executeRaw(
    `UPDATE goals SET done_event_id = '${raceId}', share_level = '${shared ? 'progress' : 'private'}' WHERE id = '${goalId}'`,
  )
  return goalId
}

/** A milestone the owner keeps private (the column default). */
async function seedPrivateGoal(ownerId: string): Promise<string> {
  const { goalId } = await seedMilestoneGoal(ownerId, {
    title: PRIVATE_TITLE,
    measureName: PRIVATE_MEASURE,
    targetDate: TARGET_DATE,
    checkpointDueOn: CHECKPOINT_DUE_ON,
  })
  return goalId
}

async function openProfile(page: Page, path: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: OWNER_NAME })).toBeVisible()
}

function goalsSection(page: Page): ReturnType<Page['getByRole']> {
  return page.getByRole('region', { name: 'Goals', exact: true })
}

test.describe('friend goals on /u/[username]', () => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)

  test('an accepted friend sees the shared goal as title, status, progress and date only', async ({
    page,
    context,
    baseURL,
    people,
  }) => {
    await seedAchievedMilestone(people.owner.id, true)
    await seedPrivateGoal(people.owner.id)
    await signInAs(context, baseURL!, people.friend)
    await openProfile(page, people.profile)

    const section = goalsSection(page)
    await expect(section.getByRole('heading', { level: 2, name: 'Goals' })).toBeVisible()
    await expect(section.getByRole('listitem')).toHaveCount(1)
    const goal = section.getByRole('listitem').first()
    await expect(goal.getByText(SHARED_TITLE, { exact: true })).toBeVisible()
    await expect(goal.getByText('Achieved', { exact: true })).toBeVisible()
    await expect(goal.getByText('100% there', { exact: true })).toBeVisible()
    await expect(goal.getByText(TARGET_DATE_TEXT, { exact: true })).toBeVisible()
    await expect(
      goal.getByRole('progressbar', { name: `${SHARED_TITLE} progress` }),
    ).toHaveAttribute('aria-valuenow', '100')
    // Nothing past the four fields: no private goal, measure or target name.
    for (const hidden of [
      PRIVATE_TITLE,
      SHARED_MEASURE,
      PRIVATE_MEASURE,
      MILESTONE_GOAL.raceLabel,
      MILESTONE_GOAL.checkpointLabel,
    ]) {
      await expect(page.getByText(hidden)).toHaveCount(0)
    }
  })

  test('a stranger sees no Goals section, though the owner shares one', async ({
    page,
    context,
    baseURL,
    people,
  }) => {
    await seedAchievedMilestone(people.owner.id, true)
    await signInAs(context, baseURL!, people.stranger)
    await openProfile(page, people.profile)
    await expect(page.getByRole('button', { name: 'Add friend' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Goals', exact: true })).toHaveCount(0)
    await expect(page.getByText(SHARED_TITLE)).toHaveCount(0)
  })

  test("the owner's Friends see control shares a goal on their friend's next visit", async ({
    page,
    context,
    baseURL,
    people,
  }) => {
    const goalId = await seedPrivateGoal(people.owner.id)
    await signInAs(context, baseURL!, people.friend)
    await openProfile(page, people.profile)
    await expect(goalsSection(page)).toHaveCount(0)

    await signInAs(context, baseURL!, people.owner)
    await page.goto(`/goals/${goalId}`)
    await expect(page.getByRole('heading', { level: 1, name: PRIVATE_TITLE })).toBeVisible()
    const control = page.getByRole('combobox', { name: 'Friends see' })
    await expect(control).toHaveText('Private')
    // Retried: a click before hydration opens nothing.
    await expect(async () => {
      await control.click()
      await expect(page.getByRole('option', { name: 'Progress' })).toBeVisible({
        timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
      })
    }).toPass()
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/goals/${goalId}`,
      { timeout: SETTLE_TIMEOUT_MS },
    )
    await page.getByRole('option', { name: 'Progress' }).click()
    await expect(control).toHaveText('Progress')
    // The control shows its pick at once and saves in the background, as the
    // owner (auth() reads the cookie). Wait for the save's own response before
    // the cookie swap, not only for the stored row: a save still unsent would go
    // out as the friend, and a response still on its way sets the owner's session
    // cookie again (see signInAs), so the friend's visit would load as the owner.
    await saved
    await expect.poll(() => goalShareLevel(goalId), { timeout: SETTLE_TIMEOUT_MS }).toBe('progress')

    await signInAs(context, baseURL!, people.friend)
    await openProfile(page, people.profile)
    await expect(goalsSection(page).getByText(PRIVATE_TITLE, { exact: true })).toBeVisible()
  })

  for (const theme of THEMES) {
    test(`the friend's view has no WCAG AA axe violations in the ${theme} theme`, async ({
      page,
      context,
      baseURL,
      people,
    }) => {
      await seedAchievedMilestone(people.owner.id, true)
      await signInAs(context, baseURL!, people.friend)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openProfile(page, people.profile)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(goalsSection(page)).toBeVisible()
      // Retried briefly: an element still mid reveal-fade reads as low contrast.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
