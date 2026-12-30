import { createHash, randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import {
  buildCheckInProposal,
  CHECK_IN_PROPOSAL_TOOL_NAME,
  type CheckInProposal,
} from '@/lib/chat/check-in-proposal'
import { WALK_REFUSALS } from '@/lib/chat/session-walk'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { axeViolations } from '../support/axe'
import { FOLLOW_UP_REPLY, fakeToolReply, holdReplyEnd, nextTurnId } from '../support/cy-stream'
import {
  ELSEWHERE_RESULTS,
  REMINDER_EVENT_TITLE,
  checkInElsewhere,
  checkInsOf,
  createSession,
  deleteEventOf,
  deleteSession,
  deleteUser,
  eventsWithDetailsOf,
  readEventTimes,
  recordChatExchange,
  seedWalkUser,
} from '../support/database'
import {
  E2E_CRON_SECRET,
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { createPushDevice, startFakePushService, type PushDevice } from '../support/push-device'
import { settle } from '../support/settle'

// cybond-specs#5, "Cy at session time", from end to end: a due session, the
// real sender route, a push received and decrypted as a browser would, the
// session page it names, "Walk me through it", Cy's card and the check-in it
// saves. The push service is a local fake (push-redirect.mjs) and `/api/chat`
// is answered here, so no model runs. Each test is its OWN fresh user.
interface Walker {
  readonly id: string
  readonly eventId: string
  readonly device: PushDevice
}

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'squat',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 90 },
          cues: ['Heels down'],
        },
        { id: 'jog', name: 'Easy jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
      ],
    },
  ],
}

const test = base.extend<{ readonly walker: Walker }>({
  timezoneId: E2E_TIMEZONE,
  walker: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const device = createPushDevice(randomUUID())
      const user = await seedWalkUser(device.subscription, PLAN)
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use({ ...user, device })
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 120_000
const FIRST_LOAD_TIMEOUT_MS = 60_000
const MIN_TARGET_PX = 44
const HTTP_UNAUTHORIZED = 401
const OPEN_ATTEMPT_MS = 1_000
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const SENDER = '/api/cron/send-reminders'
const OPENER = 'Walk me through it.'
const WORDS = 'did 3 of 8 on the last set, last one hard. skipped the jog'
const SUMMARY = `Check in ${REMINDER_EVENT_TITLE}: 1 partly, 1 skipped`
const STARTER = 'Plan my week'
const PROPOSED = `Proposed: ${SUMMARY}`
const CHECKED_IN = 'This session is checked in.'
const SAVED_RESULTS = [
  {
    itemId: 'squat',
    status: 'partial',
    actual: { kind: 'sets', reps: [8, 8, 3] },
    note: 'last one hard',
  },
  { itemId: 'jog', status: 'skipped' },
]

const startButton = (page: Page): Locator =>
  page.getByRole('button', { name: 'Walk me through it', exact: true })
const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })
const sessionLink = (page: Page): Locator => page.getByRole('link', { name: 'Open the session' })
const retryButton = (page: Page): Locator => page.getByRole('button', { name: 'Retry' })
const confirmButton = (page: Page): Locator =>
  page.getByRole('button', { name: `Confirm: ${SUMMARY}` })

/**
 * What the route's own tool answers for `WORDS`, from the stored session. The
 * version is the hash `readSessionWalk` takes, whose module needs the app's env.
 */
async function cardFor({ id, eventId }: Walker): Promise<CheckInProposal> {
  const event = (await eventsWithDetailsOf(id)).find((row) => row.id === eventId)
  const times = await readEventTimes(eventId)
  const plan = resolveExerciseBlock(event?.details ?? null)?.plan ?? null
  const proposal = buildCheckInProposal(
    {
      eventId,
      title: REMINDER_EVENT_TITLE,
      startAt: times?.startAt ?? null,
      endAt: times?.endAt ?? null,
      allDay: false,
      plan,
      planVersion: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
      ownPlan: true,
      inSeries: false,
      checkedIn: false,
    },
    {
      items: [
        { item: 'i1', status: 'partial', values: [8, 8, 3], note: 'last one hard' },
        { item: 'i2', status: 'skipped' },
      ],
    },
  )
  if ('error' in proposal) throw new Error(proposal.error)
  return proposal
}

/** Presses the button on the keyboard; the id of the chat it opened. */
async function startWalk(page: Page): Promise<string> {
  await startButton(page).focus()
  await page.keyboard.press('Enter')
  await page.waitForURL(/\/chat\/[^/]+\?seed=session$/, { timeout: FIRST_LOAD_TIMEOUT_MS })
  return new URL(page.url()).pathname.split('/').at(-1)!
}

/** From the session page to Cy's card, on the keyboard alone. */
async function walkToCard(page: Page, walker: Walker): Promise<string[]> {
  await startWalk(page)
  await expect(composer(page)).toHaveValue(OPENER)
  const followUps = await fakeToolReply(page, CHECK_IN_PROPOSAL_TOOL_NAME, {
    ...(await cardFor(walker)),
  })
  await composer(page).fill(WORDS)
  await composer(page).press('Enter')
  await expect(confirmButton(page)).toBeVisible()
  return followUps
}

/** To Cy's card, off to the session page and back to the chat, where Confirm still saves. */
async function confirmAfterReturning(
  page: Page,
  walker: Walker,
  { replyHeld = false }: { readonly replyHeld?: boolean } = {},
): Promise<void> {
  if (replyHeld) await holdReplyEnd(page)
  await page.goto(`/sessions/${walker.eventId}`)
  await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
  const turnId = nextTurnId(page)
  await walkToCard(page, walker)
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!
  await recordChatExchange(conversationId, WORDS, PROPOSED, await turnId)
  // Still running as the chat is left: the end is held for as long as it is open.
  if (replyHeld) await expect(page.getByTestId('loading-dots')).toBeVisible()
  await page.goBack()
  await page.waitForURL(`**/sessions/${walker.eventId}`)
  await page.goForward()
  await expect(page.getByText(PROPOSED, { exact: true })).toBeVisible()
  await expect(confirmButton(page)).toHaveCount(1)
  await confirmButton(page).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  expect(await checkInsOf(walker.id)).toHaveLength(1)
}

async function expectSound(page: Page, shot: string): Promise<void> {
  await page.waitForLoadState('networkidle')
  // The sidebar's active item fades in after a move: axe and the shot read the end of it.
  await settle(page)
  if (SCREENSHOT_DIR) await page.screenshot({ path: `${SCREENSHOT_DIR}/${shot}.png` })
  expect(await axeViolations(page)).toEqual([])
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

test('a due session reaches the person, Cy walks it, and their tap saves the check-in', async ({
  page,
  request,
  walker,
}) => {
  const push = await startFakePushService()
  try {
    expect((await request.get(SENDER)).status()).toBe(HTTP_UNAUTHORIZED)
    expect(push.requests).toEqual([])

    const headers = { authorization: `Bearer ${E2E_CRON_SECRET}` }
    expect((await request.get(SENDER, { headers })).ok()).toBe(true)
    const { pathname } = new URL(walker.device.subscription.endpoint)
    const received = (): Buffer[] =>
      push.requests.filter(({ path }) => path === pathname).map(({ body }) => body)
    expect(received()).toHaveLength(1)
    const payload = walker.device.open(received()[0]!)
    expect(payload).toMatchObject({
      url: `/sessions/${walker.eventId}`,
      title: expect.stringContaining(REMINDER_EVENT_TITLE),
    })

    await page.goto((payload as { readonly url: string }).url)
    await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
    const followUps = await walkToCard(page, walker)
    // The card only shows: nothing is stored until the tap.
    expect(await checkInsOf(walker.id)).toEqual([])

    await confirmButton(page).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status').getByText('Saved', { exact: true })).toBeVisible()
    // The pressed button is gone: focus is on the next step, not nowhere.
    await expect(sessionLink(page)).toBeFocused()
    expect(await checkInsOf(walker.id)).toEqual([
      {
        id: expect.any(String),
        eventId: walker.eventId,
        routeId: 'main',
        results: SAVED_RESULTS,
      },
    ])
    await expect.poll(() => followUps.length).toBe(1)
    expect(followUps[0]).toContain('[CONFIRMED]')
    await expect(page.getByText(FOLLOW_UP_REPLY, { exact: true })).toBeVisible()
    await expect(page.getByText('[CONFIRMED]')).toHaveCount(0)

    await sessionLink(page).click()
    await page.waitForURL(`**/sessions/${walker.eventId}`)
    await expect(page.getByTestId('session-stats').getByText('Checked in')).toBeVisible()
    await expect(startButton(page)).toHaveCount(0)

    // One reminder for one session, however often the sender runs.
    expect((await request.get(SENDER, { headers })).ok()).toBe(true)
    expect(received()).toHaveLength(1)
  } finally {
    await push.close()
  }
})

test('a card for a session deleted since says so and saves nothing', async ({ page, walker }) => {
  await page.goto(`/sessions/${walker.eventId}`)
  await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
  const followUps = await walkToCard(page, walker)
  await deleteEventOf(walker.id, walker.eventId)
  await confirmButton(page).click()
  await expect(page.getByText(WALK_REFUSALS.gone, { exact: true })).toBeVisible()
  await expect(page.getByText('Saved', { exact: true })).toHaveCount(0)
  // Trying again can't help, and there is no session to open.
  await expect(retryButton(page)).toHaveCount(0)
  await expect(sessionLink(page)).toHaveCount(0)
  expect(followUps).toEqual([])
  expect(await checkInsOf(walker.id)).toEqual([])
})

test('a second tap goes back to the same walk, and the popup never opens it', async ({
  page,
  walker,
}) => {
  await page.goto(`/sessions/${walker.eventId}`)
  await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
  const id = await startWalk(page)
  await expect(composer(page)).toHaveValue(OPENER)
  // A session's chat, with the waiting text or without it: no general prompts.
  await composer(page).fill('')
  await expect(page.getByRole('button', { name: STARTER })).toHaveCount(0)
  await expect(page.getByText("Let's go through this session.")).toBeVisible()
  await expect(composer(page)).toHaveAttribute('placeholder', 'Say how this session went...')

  // Never used: the same chat, waiting text and all.
  await page.goto(`/sessions/${walker.eventId}`)
  expect(await startWalk(page)).toBe(id)
  await expect(composer(page)).toHaveValue(OPENER)

  // Used: the same chat, where it was left, with nothing typed for them.
  await recordChatExchange(id, WORDS, FOLLOW_UP_REPLY)
  await page.goto(`/sessions/${walker.eventId}`)
  expect(await startWalk(page)).toBe(id)
  await expect(page.getByText(WORDS, { exact: true })).toBeVisible()
  await expect(composer(page)).toHaveValue('')
  await expect(page.getByRole('button', { name: STARTER })).toHaveCount(0)

  // Its own name in the list of chats, not the daily check-in's.
  await page.goto('/reflections')
  await expect(page.getByRole('cell', { name: 'Walk-through', exact: true })).toBeVisible()
  await expect(page.getByText('Daily Check-in', { exact: true })).toHaveCount(0)

  // Elsewhere Cy starts with their ordinary chats: here there is none yet.
  await page.goto('/events')
  const popup = page.getByRole('dialog', { name: 'Cy assistant' })
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-chat')))
    await expect(popup).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
  }).toPass()
  await expect(popup.getByRole('button', { name: STARTER, exact: true })).toBeVisible()
  await expect(popup.getByText(WORDS, { exact: true })).toHaveCount(0)
})

test('an undecided card is still there on the way back to the chat', async ({ page, walker }) => {
  await confirmAfterReturning(page, walker)
})

test('an undecided card is still there when the chat was left before its reply ended', async ({
  page,
  walker,
}) => {
  await confirmAfterReturning(page, walker, { replyHeld: true })
})

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    const name = `${viewport.width}-${theme}`
    test(`the start, the card and the saved card are sound at ${name}`, async ({
      page,
      walker,
    }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(`/sessions/${walker.eventId}`)
      await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await settle(page)
      const box = await startButton(page).boundingBox()
      expect(box?.height).toBeGreaterThanOrEqual(MIN_TARGET_PX)
      await expectSound(page, `1-session-${name}`)

      await walkToCard(page, walker)
      await expectSound(page, `2-card-${name}`)

      // The server stores the exchange before the card can be tapped.
      await recordChatExchange(new URL(page.url()).pathname.split('/').at(-1)!, WORDS, PROPOSED)
      await confirmButton(page).click()
      await expect(page.getByText('Saved', { exact: true })).toBeVisible()
      await expectSound(page, `3-saved-${name}`)

      // Another page and back: the same card, still Saved, and only once.
      await sessionLink(page).click()
      await page.waitForURL(`**/sessions/${walker.eventId}`)
      await page.goBack()
      await expect(page.getByText(PROPOSED, { exact: true })).toBeVisible()
      await expect(page.getByText('Saved', { exact: true })).toHaveCount(1)
      await expect(sessionLink(page)).toHaveCount(1)
      await expect(confirmButton(page)).toHaveCount(0)
      await expectSound(page, `5-returned-${name}`)

      // A reload keeps the text only, which must not read as unsaved.
      // Asked for inside the messages region: while the page streams in, the
      // server's copy is in the document too, hidden, for a few milliseconds.
      await page.reload()
      await expect(
        page.getByRole('region', { name: 'Chat messages' }).getByText(CHECKED_IN, { exact: true }),
      ).toBeVisible()
      await expect(page.getByText('Saved', { exact: true })).toHaveCount(0)
      await expect(sessionLink(page)).toHaveAttribute('href', `/sessions/${walker.eventId}`)
      await expectSound(page, `6-reloaded-${name}`)
    })

    test(`a card for a session checked in elsewhere says so and is sound at ${name}`, async ({
      page,
      walker,
    }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(`/sessions/${walker.eventId}`)
      await expect(startButton(page)).toBeVisible({ timeout: FIRST_LOAD_TIMEOUT_MS })
      const followUps = await walkToCard(page, walker)
      await checkInElsewhere(walker)
      await confirmButton(page).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(WALK_REFUSALS.checkedIn, { exact: true })).toBeVisible()
      await expect(retryButton(page)).toHaveCount(0)
      await expect(sessionLink(page)).toBeFocused()
      expect(followUps).toEqual([])
      expect(await checkInsOf(walker.id)).toEqual([
        expect.objectContaining({ results: ELSEWHERE_RESULTS }),
      ])
      await expectSound(page, `4-refused-${name}`)
    })
  }
}
