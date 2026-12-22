import { randomUUID } from 'node:crypto'
import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  SHORT_CONVERSATION_TITLE,
  addMeasureEntry,
  createSession,
  deleteSession,
  deleteUser,
  grantCredits,
  measureEntriesOf,
  seedGoalsUser,
  seedShortConversation,
  writeGoalBatch,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#39 slice 4 against the real database: Cy's measure-entry
// proposal writes nothing until the person presses Confirm, and then exactly
// one `cy` entry through the session-bound action. `/api/chat` is answered
// here with a UI-message stream, so no model runs. Each test signs in as its
// OWN fresh user (seedGoalsUser), so no shared row changes.
interface Owner {
  readonly id: string
  readonly conversationId: string
}

const test = base.extend<{ readonly owner: Owner }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
      // An empty balance swaps the composer for a top-up card.
      await grantCredits(user.id)
      const conversationId = await seedShortConversation(user.id)
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use({ id: user.id, conversationId })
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
const DAY_MS = 24 * 60 * 60 * 1000
const MEASURE_NAME = 'Body weight'
const SEEDED_KG = 80.3
const PROPOSED_KG = 79.4
const PROPOSED_AMOUNT = '79.4 kg'
const SUMMARY = `Log ${PROPOSED_AMOUNT} for ${MEASURE_NAME}`
const FOLLOW_UP_REPLY = 'Noted.'
const REFUSAL_REPLY = 'I could not find that measure.'

/** The UTC day `offset` days from now, as YYYY-MM-DD. */
function day(offset: number): string {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10)
}

/** A day as the card words it: "Dec 8, 2026". */
function longDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

interface SeededMeasure {
  readonly goalId: string
  readonly measureId: string
}

/** A goal with one mass measure for `userId`, and one manual entry three days back. */
async function seedWeightMeasure(userId: string): Promise<SeededMeasure> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeGoalBatch({
    userId,
    goalId,
    title: 'Lose weight before spring',
    startedOn: day(-21),
    measures: [{ id: measureId, name: MEASURE_NAME, dimension: 'mass', freeUnit: null }],
    targets: [
      {
        measureId,
        label: 'Reach 78 kg',
        kind: 'reach',
        window: 'entry',
        aggregation: 'latest',
        comparator: 'lte',
        value: 78,
        valueHi: null,
        baseline: 82,
        startsOn: null,
        dueOn: day(60),
      },
    ],
    now: new Date(),
  })
  await addMeasureEntry(userId, measureId, SEEDED_KG, day(-3))
  return { goalId, measureId }
}

type StreamChunk = Readonly<Record<string, unknown>>

function streamBody(chunks: readonly StreamChunk[]): string {
  return [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('')
}

function textChunks(id: string, text: string): StreamChunk[] {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ]
}

const STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'x-vercel-ai-ui-message-stream': 'v1',
} as const

/**
 * Answers the next `/api/chat` call with Cy's `proposeMeasureEntry` tool
 * output (plus `replyText` when given) and every later call with plain text.
 * A card's Confirm and Deny each send a transcript line, which is a second
 * call: the returned array collects those later request bodies.
 */
async function fakeProposalReply(
  page: Page,
  output: StreamChunk,
  replyText?: string,
): Promise<string[]> {
  const followUps: string[] = []
  await page.route('**/api/chat', (route) => {
    followUps.push(route.request().postData() ?? '')
    return route.fulfill({
      status: 200,
      headers: STREAM_HEADERS,
      body: streamBody([
        { type: 'start' },
        ...textChunks('follow-up', FOLLOW_UP_REPLY),
        { type: 'finish' },
      ]),
    })
  })
  const toolCallId = 'call-measure'
  // Registered last, so it answers first, once.
  await page.route(
    '**/api/chat',
    (route) =>
      route.fulfill({
        status: 200,
        headers: STREAM_HEADERS,
        body: streamBody([
          { type: 'start' },
          { type: 'tool-input-available', toolCallId, toolName: 'proposeMeasureEntry', input: {} },
          { type: 'tool-output-available', toolCallId, output },
          ...(replyText === undefined ? [] : textChunks('reply', replyText)),
          { type: 'finish' },
        ]),
      }),
    { times: 1 },
  )
  return followUps
}

function proposalFor(measureId: string, date: string): StreamChunk {
  return {
    measureId,
    measureName: MEASURE_NAME,
    value: PROPOSED_KG,
    unit: 'kg',
    date,
    amount: PROPOSED_AMOUNT,
  }
}

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })
const confirmButton = (page: Page): Locator =>
  page.getByRole('button', { name: `Confirm: ${SUMMARY}` })
const denyButton = (page: Page): Locator => page.getByRole('button', { name: `Deny: ${SUMMARY}` })

async function askCy(page: Page, owner: Owner, theme: (typeof THEMES)[number]): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(`/chat/${owner.conversationId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(SHORT_CONVERSATION_TITLE)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await composer(page).fill('I weighed 79.4 kilos yesterday')
  await composer(page).press('Enter')
}

test.describe('Cy proposes a measure entry', () => {
  test.beforeEach(() => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  })

  test('Confirm writes exactly one cy entry, shown on the goal page', async ({ page, owner }) => {
    const { goalId, measureId } = await seedWeightMeasure(owner.id)
    const date = day(-1)
    const seeded = { measureId, value: SEEDED_KG, localDate: day(-3), source: 'manual' }
    const followUps = await fakeProposalReply(page, proposalFor(measureId, date))
    await askCy(page, owner, 'dark')

    await expect(confirmButton(page)).toBeVisible()
    await expect(page.getByText(MEASURE_NAME, { exact: true })).toBeVisible()
    await expect(page.getByText(PROPOSED_AMOUNT, { exact: true })).toBeVisible()
    await expect(page.getByText(longDay(date), { exact: true })).toBeVisible()
    // Showing the card wrote nothing.
    expect(await measureEntriesOf(owner.id)).toEqual([seeded])

    await confirmButton(page).click()
    await expect(page.getByText('Logged', { exact: true })).toBeVisible()
    await expect(confirmButton(page)).toHaveCount(0)
    await expect(denyButton(page)).toHaveCount(0)
    await expect.poll(() => followUps.length).toBe(1)
    expect(followUps[0]).toContain(
      `[CONFIRMED] Logged ${PROPOSED_AMOUNT} for ${MEASURE_NAME} on ${date}`,
    )
    // cybond-specs#50: the model reads the signal; the transcript never shows it.
    await expect(page.getByText(FOLLOW_UP_REPLY, { exact: true })).toBeVisible()
    await expect(page.getByText('[CONFIRMED]')).toHaveCount(0)
    expect(await measureEntriesOf(owner.id)).toEqual([
      seeded,
      { measureId, value: PROPOSED_KG, localDate: date, source: 'cy' },
    ])

    await page.goto(`/goals/${goalId}`)
    const entries = page.getByRole('list', { name: `${MEASURE_NAME} entries` })
    await expect(entries.getByRole('listitem')).toHaveCount(2)
    await expect(
      entries.getByRole('listitem').filter({ hasText: PROPOSED_AMOUNT }).getByText(longDay(date)),
    ).toBeVisible()
  })

  test('Deny writes nothing', async ({ page, owner }) => {
    const { measureId } = await seedWeightMeasure(owner.id)
    const before = await measureEntriesOf(owner.id)
    const date = day(-1)
    const followUps = await fakeProposalReply(page, proposalFor(measureId, date))
    await askCy(page, owner, 'dark')

    await denyButton(page).click()
    await page.getByRole('textbox', { name: 'Why not? (optional)' }).fill('Wrong scale')
    // The composer's submit button is named Send too; the card's is the labelled one.
    await page.locator('button[aria-label="Send"]').click()
    await expect(page.getByText('Declined', { exact: true })).toBeVisible()
    await expect(confirmButton(page)).toHaveCount(0)
    await expect.poll(() => followUps.length).toBe(1)
    // cybond-specs#52: the denial names the declined entry, then the reason.
    expect(followUps[0]).toContain(
      `[DENY] Log ${PROPOSED_AMOUNT} for ${MEASURE_NAME} on ${date} reason: Wrong scale`,
    )
    expect(await measureEntriesOf(owner.id)).toEqual(before)
  })

  test('a tool error draws no card', async ({ page, owner }) => {
    await seedWeightMeasure(owner.id)
    const before = await measureEntriesOf(owner.id)
    await fakeProposalReply(page, { error: 'Measure not found' }, REFUSAL_REPLY)
    await askCy(page, owner, 'dark')

    await expect(page.getByText(REFUSAL_REPLY, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Confirm|Deny): / })).toHaveCount(0)
    await expect(page.getByText('Measure not found')).toHaveCount(0)
    expect(await measureEntriesOf(owner.id)).toEqual(before)
  })

  test("another person's measure fails on Confirm and writes nothing", async ({ page, owner }) => {
    const other = await seedGoalsUser()
    try {
      const theirs = await seedWeightMeasure(other.id)
      const before = await measureEntriesOf(other.id)
      const followUps = await fakeProposalReply(page, proposalFor(theirs.measureId, day(-1)))
      await askCy(page, owner, 'dark')

      await confirmButton(page).click()
      await expect(page.getByText('Measure not found', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
      await expect(page.getByText('Logged', { exact: true })).toHaveCount(0)
      expect(followUps).toEqual([])
      expect(await measureEntriesOf(owner.id)).toEqual([])
      expect(await measureEntriesOf(other.id)).toEqual(before)
    } finally {
      await deleteUser(other.id)
    }
  })

  for (const [width, viewport] of WIDTHS) {
    for (const theme of THEMES) {
      test(`the card has no axe violations at ${width}px in the ${theme} theme`, async ({
        page,
        owner,
      }) => {
        await page.setViewportSize(viewport)
        const { measureId } = await seedWeightMeasure(owner.id)
        await fakeProposalReply(page, proposalFor(measureId, day(-1)))
        await askCy(page, owner, theme)
        await expect(confirmButton(page)).toBeVisible()
        await expect(denyButton(page)).toBeVisible()
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  }
})
