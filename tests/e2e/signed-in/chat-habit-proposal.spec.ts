import type { Locator, Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  buildHabitProposal,
  type HabitProposal,
  type HabitProposalInput,
} from '@/lib/chat/habit-proposal'
import { COMPOSER_DRAFT_KEY_PREFIX } from '@/lib/chat/composer-draft'
import { findExerciseBlock } from '@/lib/schemas/detail-blocks'
import { SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { axeViolations } from '../support/axe'
import { fakeToolReply, nextTurnId } from '../support/cy-stream'
import {
  SHORT_CONVERSATION_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  eventsOfUser,
  eventsWithDetailsOf,
  grantCredits,
  habitsOfUser,
  recordChatExchange,
  seedGoalsUser,
  seedShortConversation,
  seedTimedEvent,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { test as base, expect } from '../support/test'

// Cy's habit proposal against the real database. `/api/chat` is answered here,
// so no model runs, with the output the app's own builder makes; the week
// lookup and the write are the app's own. Each test signs in as its OWN fresh
// user, so no shared row changes.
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

const WIDTHS = [
  ['375', { width: 375, height: 812 }],
  ['1280', { width: 1280, height: 800 }],
] as const
const DESKTOP = WIDTHS[1][1]
const NARROW = { width: 320, height: 720 } as const
// Shorter than an open plan, so reading it to the end takes scrolling.
const SHORT_WINDOW = { width: 1280, height: 480 } as const
const THEMES = ['light', 'dark'] as const
type Theme = (typeof THEMES)[number]
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const OPEN_ATTEMPT_MS = 1_000
const DAY_MS = 24 * 60 * 60 * 1000
const MONDAY = 1
const TITLE = 'Steady strength'
const QUESTION = 'Help me get a little stronger'
const FIXED_TITLE = 'Warehouse shift'
const MEDICAL_LINE = 'This plan is not medical advice.'

const at = (date: string, time: string): Date => new Date(`${date}T${time}:00Z`)

/** The UTC day `offset` days after `date`, as YYYY-MM-DD. */
function plusDays(date: string, offset: number): string {
  return new Date(at(date, '00:00').getTime() + offset * DAY_MS).toISOString().slice(0, 10)
}

/** The first Monday after today, so every session is still to come. */
function nextMonday(): string {
  const day = new Date(Date.now() + DAY_MS)
  while (day.getUTCDay() !== MONDAY) day.setTime(day.getTime() + DAY_MS)
  return day.toISOString().slice(0, 10)
}

const SQUAT_DOSE = { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 } as const
const CIRCUIT_DOSE = {
  kind: 'circuit',
  rounds: 3,
  restSec: 60,
  parts: [
    { id: 'march', name: 'Marching bridge', dose: { kind: 'duration', minutes: 1 } },
    { id: 'plank', name: 'Side plank', dose: { kind: 'hold', holds: 1, holdSec: 20 } },
  ],
} as const
const STRETCH_DOSE = { kind: 'hold', holds: 2, holdSec: 30, perSide: true } as const

/** Three weekdays, each with its own time, length, title and plan, for two weeks. */
function habitInput(date: string): HabitProposalInput {
  return {
    title: TITLE,
    description: 'Three short sessions that build up slowly.',
    date,
    weeks: 2,
    weeklyTarget: 2,
    sessions: [
      { day: 'Mon', start: '07:00', minutes: 30, title: 'Easy start', exercises: ['squat'] },
      {
        day: 'Wed',
        start: '18:15',
        minutes: 45,
        title: 'Finisher day',
        exercises: ['squat', 'finisher'],
      },
      { day: 'Fri', start: '12:00', minutes: 20, title: 'Loosen up', exercises: ['stretch'] },
    ],
    exercises: [
      {
        id: 'squat',
        name: 'Chair squat',
        dose: SQUAT_DOSE,
        cues: ['Sit back slowly', 'Keep both heels down'],
        diagram: SQUAT_DIAGRAM,
      },
      { id: 'finisher', name: 'Easy finisher', dose: CIRCUIT_DOSE },
      { id: 'stretch', name: 'Calf stretch', dose: STRETCH_DOSE },
    ],
  }
}

function built(input: HabitProposalInput): HabitProposal {
  const result = buildHabitProposal(input, false)
  if (!result.ok) throw new Error(result.error)
  return result.proposal
}

const confirmButton = (page: Page): Locator => page.getByRole('button', { name: /^Confirm: / })
const denyButton = (page: Page): Locator => page.getByRole('button', { name: /^Deny: / })
const planButton = (page: Page, day: string): Locator =>
  page.getByRole('button', { name: `Show plan: ${day}, ` })
const added = (page: Page): Locator => page.getByText('Added', { exact: true })
/** What holds the focus; matches nothing when that is the page body. */
const focused = (page: Page): Locator => page.locator(':focus')

/** Makes Cy's next reply propose `input`; returns the later `/api/chat` request bodies. */
async function fakeHabit(page: Page, input: HabitProposalInput): Promise<string[]> {
  return fakeToolReply(page, 'proposeHabit', { ...built(input) })
}

async function ask(composer: Locator): Promise<void> {
  await composer.fill(QUESTION)
  await composer.press('Enter')
}

/** Cy proposes `input` on /chat; returns the later `/api/chat` request bodies. */
async function propose(
  page: Page,
  owner: Owner,
  input: HabitProposalInput,
  theme: Theme = 'dark',
): Promise<string[]> {
  const followUps = await fakeHabit(page, input)
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(`/chat/${owner.conversationId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(SHORT_CONVERSATION_TITLE)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await ask(page.getByRole('textbox', { name: 'Message Cy' }))
  await expect(confirmButton(page)).toBeVisible()
  return followUps
}

/** Opens the popup away from /chat and has Cy propose the habit in it. */
async function proposeInPopup(page: Page): Promise<Locator> {
  await page.setViewportSize(DESKTOP)
  await fakeHabit(page, habitInput(nextMonday()))
  await page.goto('/events')
  const panel = page.getByRole('dialog', { name: 'Cy assistant' })
  // A click before hydration has no handler yet; once open, the fab is gone.
  await expect(async () => {
    if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Open Cy' }).click()
    await expect(panel).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  await ask(panel.getByRole('textbox', { name: 'Message Cy' }))
  await expect(panel.getByRole('button', { name: `Confirm: ${TITLE}` })).toBeVisible()
  return panel
}

async function expand(page: Page, panel: Locator, owner: Owner): Promise<void> {
  await panel.getByRole('button', { name: 'Expand to full chat' }).click()
  await page.waitForURL(`**/chat/${owner.conversationId}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(SHORT_CONVERSATION_TITLE)
  await expect(panel).toHaveCount(0)
}

test.describe('Cy proposes a habit', () => {
  test.beforeEach(() => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  })

  test('Confirm makes one tracked series, each weekday with its own time, title and plan', async ({
    page,
    owner,
  }) => {
    const monday = nextMonday()
    const followUps = await propose(page, owner, habitInput(monday))
    // Nothing is written before Confirm.
    expect(await habitsOfUser(owner.id)).toEqual([])

    await confirmButton(page).click()
    await expect(added(page)).toBeVisible()
    await expect(focused(page)).toHaveText('Added')
    await expect(confirmButton(page)).toHaveCount(0)
    await expect(denyButton(page)).toHaveCount(0)
    await expect.poll(() => followUps.length).toBe(1)
    expect(followUps[0]).toContain(
      `[CONFIRMED] ${TITLE} — habit from ${monday}, Mon 07:00–07:30, Wed 18:15–19:00, Fri 12:00–12:20`,
    )

    expect(await habitsOfUser(owner.id)).toEqual([{ title: TITLE, tracked: true, weeklyTarget: 2 }])
    const stored = (await eventsWithDetailsOf(owner.id)).map((event) => ({
      title: event.title,
      startAt: event.startAt,
      endAt: event.endAt,
      plan: findExerciseBlock(event.details)?.plan.routes.flatMap(({ items }) =>
        items.map(({ name, dose }) => ({ name, dose })),
      ),
    }))
    const squat = { name: 'Chair squat', dose: SQUAT_DOSE }
    const week = (offset: number): unknown[] => {
      const [mon, wed, fri] = [0, 2, 4].map((day) => plusDays(monday, offset + day)) as [
        string,
        string,
        string,
      ]
      return [
        { title: 'Easy start', startAt: at(mon, '07:00'), endAt: at(mon, '07:30'), plan: [squat] },
        {
          title: 'Finisher day',
          startAt: at(wed, '18:15'),
          endAt: at(wed, '19:00'),
          plan: [squat, { name: 'Easy finisher', dose: CIRCUIT_DOSE }],
        },
        {
          title: 'Loosen up',
          startAt: at(fri, '12:00'),
          endAt: at(fri, '12:20'),
          plan: [{ name: 'Calf stretch', dose: STRETCH_DOSE }],
        },
      ]
    }
    expect(stored).toEqual([...week(0), ...week(7)])
    const seriesIds = new Set((await eventsOfUser(owner.id)).map(({ seriesId }) => seriesId))
    expect(seriesIds.size).toBe(1)
    expect(seriesIds).not.toContain(null)
  })

  test('a plan opens, reads to its end and closes by keyboard', async ({ page, owner }) => {
    await page.setViewportSize(SHORT_WINDOW)
    await propose(page, owner, habitInput(nextMonday()))
    const wednesday = planButton(page, 'Wed')
    // Another day's lines follow the open plan, then the card's own last one.
    const lastLine = page.getByText(MEDICAL_LINE)
    await expect(lastLine).toHaveCount(1)

    await denyButton(page).focus()
    await page.keyboard.press('Tab')
    await expect(planButton(page, 'Mon')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(wednesday).toBeFocused()
    await expect(wednesday).toHaveAttribute('aria-expanded', 'false')

    await page.keyboard.press('Enter')
    await expect(wednesday).toHaveAttribute('aria-expanded', 'true')
    const items = page.getByRole('listitem').filter({ has: wednesday }).getByRole('list', {
      name: 'Plan items',
    })
    await expect(items.getByRole('heading')).toHaveText(['Chair squat', 'Easy finisher'])
    await expect(items.getByText('3 sets of 5 to 8, rest 90 s')).toBeVisible()
    await expect(page.getByRole('list', { name: 'Easy finisher parts' })).toContainText(
      'Side plank',
    )
    await expect(async () => {
      await page.keyboard.press('ArrowDown')
      await expect(lastLine).toBeInViewport({ timeout: 100 })
    }).toPass({ timeout: SETTLE_TIMEOUT_MS })

    await expect(wednesday).toBeFocused()
    await page.keyboard.press('Space')
    await expect(wednesday).toHaveAttribute('aria-expanded', 'false')
    await expect(items).toHaveCount(0)
  })

  test('warns about a fixed event in the first week and can still be added', async ({
    page,
    owner,
  }) => {
    const monday = nextMonday()
    const wednesday = plusDays(monday, 2)
    const [start, end] = [at(wednesday, '14:00'), at(wednesday, '22:00')]
    await seedTimedEvent(owner.id, FIXED_TITLE, start, end, true)
    await fakeHabit(page, habitInput(monday))
    await page.goto(`/chat/${owner.conversationId}`)
    await ask(page.getByRole('textbox', { name: 'Message Cy' }))

    await expect(page.getByTestId('fixed-warning')).toHaveText(
      `This overlaps a fixed event: ${FIXED_TITLE}.`,
    )
    await expect(confirmButton(page)).toHaveCount(0)
    await page.getByRole('button', { name: 'Add anyway' }).click()
    await expect(confirmButton(page)).toBeFocused()
    await confirmButton(page).click()
    await expect(added(page)).toBeVisible()

    expect(await habitsOfUser(owner.id)).toHaveLength(1)
    const events = await eventsOfUser(owner.id)
    // Its own six sessions beside the shift, which stays where it was.
    expect(events).toHaveLength(7)
    expect(events.find(({ title }) => title === FIXED_TITLE)).toMatchObject({
      startAt: start,
      endAt: end,
      fixed: true,
    })
  })

  test('Expand carries an unanswered card to /chat once, where Confirm makes one series', async ({
    page,
    owner,
  }) => {
    const panel = await proposeInPopup(page)
    await expand(page, panel, owner)

    await expect(confirmButton(page)).toHaveCount(1)
    await expect(denyButton(page)).toHaveCount(1)
    await confirmButton(page).click()
    await expect(added(page)).toHaveCount(1)
    expect(await habitsOfUser(owner.id)).toHaveLength(1)
    expect(await eventsOfUser(owner.id)).toHaveLength(6)
  })

  test('a carried card left undecided is there on the next visit, and gone on a reload once decided', async ({
    page,
    owner,
  }) => {
    const turnId = nextTurnId(page)
    const panel = await proposeInPopup(page)
    await expand(page, panel, owner)
    await expect(confirmButton(page)).toHaveCount(1)
    await recordChatExchange(owner.conversationId, QUESTION, `Proposed: ${TITLE}`, await turnId)

    // Away and back inside the app: the open cards are this page's memory.
    await page.goBack()
    await page.waitForURL('**/events')
    await expect(confirmButton(page)).toHaveCount(0)
    await page.goForward()
    await page.waitForURL(`**/chat/${owner.conversationId}`)
    await expect(confirmButton(page)).toHaveCount(1)
    expect(await habitsOfUser(owner.id)).toEqual([])

    await confirmButton(page).click()
    await expect(added(page)).toBeVisible()
    await page.reload()
    // The composer takes text only once hydrated, and a carried card is drawn on mount.
    await page.getByRole('textbox', { name: 'Message Cy' }).fill('Thanks')
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await expect(confirmButton(page)).toHaveCount(0)
    expect(await habitsOfUser(owner.id)).toHaveLength(1)
  })

  test('a card answered in the popup does not come back open after Expand', async ({
    page,
    owner,
  }) => {
    const panel = await proposeInPopup(page)
    await panel.getByRole('button', { name: `Confirm: ${TITLE}` }).click()
    await expect(panel.getByText('Added', { exact: true })).toBeVisible()
    await expand(page, panel, owner)

    // The composer takes text only once hydrated, and a carried card is drawn on mount.
    const composer = page.getByRole('textbox', { name: 'Message Cy' })
    await composer.fill('Thanks')
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await expect(confirmButton(page)).toHaveCount(0)
    await expect(denyButton(page)).toHaveCount(0)
    expect(await habitsOfUser(owner.id)).toHaveLength(1)
  })

  test('signing out from the sidebar clears what the chat kept in this tab', async ({
    page,
    owner,
  }) => {
    const panel = await proposeInPopup(page)
    await panel.getByRole('textbox', { name: 'Message Cy' }).fill('Not on Fridays')
    await panel.getByRole('button', { name: 'Close panel' }).click()
    await expect(panel).toHaveCount(0)
    const keptKeys = (): Promise<string[]> =>
      page.evaluate(() =>
        Object.keys(window.sessionStorage).filter((key) => key.startsWith('chat-')),
      )
    expect(await keptKeys()).toEqual([`${COMPOSER_DRAFT_KEY_PREFIX}${owner.conversationId}`])
    await page
      .getByRole('complementary', { name: 'Main sidebar' })
      .getByRole('button', { name: 'Sign out' })
      .click()
    await page.waitForURL('**/login')
    expect(await keptKeys()).toEqual([])
  })

  test('Cancel gives Deny the focus back; Deny with a reason sends it and writes nothing', async ({
    page,
    owner,
  }) => {
    const monday = nextMonday()
    const followUps = await propose(page, owner, habitInput(monday))
    const reason = page.getByRole('textbox', { name: 'Why not? (optional)' })
    const cardButton = (name: string): Locator =>
      reason.locator('xpath=..').getByRole('button', { name, exact: true })

    await denyButton(page).press('Enter')
    await cardButton('Cancel').press('Enter')
    await expect(reason).toHaveCount(0)
    await expect(denyButton(page)).toBeFocused()

    await page.keyboard.press('Enter')
    await reason.fill('Mornings are too early')
    await cardButton('Send').press('Enter')
    await expect(focused(page)).toHaveText('Declined')
    await expect.poll(() => followUps.length).toBe(1)
    expect(followUps[0]).toContain(
      `[DENY] ${TITLE} — habit from ${monday}, Mon 07:00–07:30, Wed 18:15–19:00, Fri 12:00–12:20 reason: Mornings are too early`,
    )
    // The reply to the reason has landed and left the focus alone.
    await expect(page.getByText('Noted.')).toBeVisible()
    await expect(focused(page)).toHaveText('Declined')
    expect(await habitsOfUser(owner.id)).toEqual([])
    expect(await eventsOfUser(owner.id)).toEqual([])
  })

  test('a lost answer puts the focus on the failure, and Retry does not add it twice', async ({
    page,
    owner,
  }) => {
    await propose(page, owner, habitInput(nextMonday()))
    let lost = 0
    await page.route(`**/chat/${owner.conversationId}`, async (route) => {
      const request = route.request()
      const isWrite =
        request.headers()['next-action'] !== undefined && request.postData()?.includes(TITLE)
      if (!isWrite || lost > 0) return route.fallback()
      lost += 1
      // The write reaches the server; only its answer is lost.
      await route.fetch()
      return route.abort()
    })

    await confirmButton(page).press('Enter')
    await expect(focused(page)).toHaveText(
      'Could not confirm that it went through. Check your connection, then check what was saved before you try again.',
    )
    expect(lost).toBe(1)
    expect(await habitsOfUser(owner.id)).toHaveLength(1)

    await page.getByRole('button', { name: 'Retry' }).press('Enter')
    await expect(focused(page)).toHaveText('Added')
    expect(await habitsOfUser(owner.id)).toHaveLength(1)
    expect(await eventsOfUser(owner.id)).toHaveLength(6)
  })

  test('nothing runs sideways at 320px with long names and a plan open', async ({
    page,
    owner,
  }) => {
    await page.setViewportSize(NARROW)
    const input = habitInput(nextMonday())
    const [squat, finisher, stretch] = input.exercises!
    await propose(page, owner, {
      ...input,
      title: 'Strengthandmobilitywithoutanyequipment before the working day begins',
      exercises: [
        { ...squat!, name: 'Slow chair squat with a three second pause and both hands forward' },
        {
          ...finisher!,
          name: 'Standingbalanceandcoordinationcircuitwithoutequipment',
          dose: {
            ...CIRCUIT_DOSE,
            parts: [
              { ...CIRCUIT_DOSE.parts[0], name: 'Alternatingsinglelegmarchingbridgewithapause' },
              CIRCUIT_DOSE.parts[1],
            ],
          },
        },
        stretch!,
      ],
    })
    await planButton(page, 'Wed').click()
    await expect(page.getByRole('list', { name: 'Plan items' })).toBeVisible()

    const sideways = await denyButton(page).evaluate((deny, lastLine) => {
      let content: HTMLElement = deny as HTMLElement
      while (!content.textContent?.includes(lastLine)) content = content.parentElement!
      let card = content
      while (getComputedStyle(card).borderLeftWidth === '0px') card = card.parentElement!
      const log = card.closest('[data-testid="chat-scroll"]')!
      const page = document.documentElement
      // What is drawn, by its own boxes: the card's scrollWidth also counts the
      // invisible hit area that reaches a few pixels past the Deny circle.
      // Everything keeps to the text column but the "Show plan" buttons: they
      // reach into the card's padding on purpose (the arrow lines up with the
      // text), up to the card's border.
      const outside = (node: Element | Range, box: DOMRect): boolean =>
        [...node.getClientRects()].some(
          ({ left, right, width }) => width > 0 && (left < box.left - 1 || right > box.right + 1),
        )
      const column = content.getBoundingClientRect()
      const edge = card.getBoundingClientRect()
      const texts: string[] = []
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const range = document.createRange()
        range.selectNodeContents(walker.currentNode)
        if (outside(range, column)) texts.push(walker.currentNode.textContent ?? '')
      }
      return {
        page: page.scrollWidth - page.clientWidth,
        log: log.scrollWidth - log.clientWidth,
        texts,
        boxes: [...content.querySelectorAll('*')]
          .filter((el) => {
            const isPlanButton = el.closest('button')?.textContent?.startsWith('Show plan')
            return outside(el, isPlanButton ? edge : column)
          })
          .map((el) => el.outerHTML),
      }
    }, MEDICAL_LINE)
    expect(sideways).toEqual({ page: 0, log: 0, texts: [], boxes: [] })
  })

  for (const [width, viewport] of WIDTHS) {
    for (const theme of THEMES) {
      test(`an open plan has no axe violations at ${width}px in the ${theme} theme`, async ({
        page,
        owner,
      }) => {
        await page.setViewportSize(viewport)
        await propose(page, owner, habitInput(nextMonday()), theme)
        await planButton(page, 'Wed').click()
        await expect(page.getByRole('list', { name: 'Plan items' })).toBeVisible()
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  }
})
