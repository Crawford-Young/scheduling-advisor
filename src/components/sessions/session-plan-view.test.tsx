import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckInResults, Dose, SessionPlan } from '@/lib/schemas/session-plan'
import type { SavedCheckIn } from '@/lib/check-in-draft'
import { WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'
import { GET_READY_SEGMENT } from '@/lib/session-timer'
import { playDoneCue, playSegmentCue, playStartCue, unlockTimerAudio } from '@/lib/timer-audio'
import { TIMER_MUTE_STORAGE_KEY } from '@/hooks/use-timer-mute'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { checkInMeasureFields } from '@/lib/goals/check-in-measures'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { PULL_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { SessionPlanView } from './session-plan-view'

const READ_AT = '2026-11-30T09:00:00.000Z'
const { saveSessionPlan } = vi.hoisted(() => ({
  saveSessionPlan: vi.fn<(input: unknown) => Promise<unknown>>(),
}))

vi.mock('@/server/actions/session-plan', () => ({ saveSessionPlan }))
vi.mock('@/server/actions/check-ins', () => ({ saveCheckInChanges: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ startSessionWalk: vi.fn() }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/server/actions/check-in-measures', () => ({ logCheckInMeasures: vi.fn() }))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const TITLE = 'Strength'
// Local wall clock (no TZ is pinned), so the day reads Mon 30 Nov in any zone.
const START_AT = new Date(2026, 10, 30, 17, 15).toISOString()

vi.mock('@/lib/timer-audio', () => ({
  unlockTimerAudio: vi.fn(),
  playSegmentCue: vi.fn(),
  playDoneCue: vi.fn(),
  playStartCue: vi.fn(),
}))

const SAVED_AT = '2026-12-01T09:00:00.000Z'

type SaveAnswer = Awaited<ReturnType<typeof saveCheckInChanges>>

/** The answer of a save, with the check-in as it is stored after it. */
function answerWith(results: CheckInResults): SaveAnswer {
  return { data: { savedAt: SAVED_AT, results } }
}

/** A save nobody else's change meets: what was sent is what is stored. */
async function storesWhatWasSent(input: unknown): Promise<SaveAnswer> {
  return answerWith((input as { results: CheckInResults }).results)
}

/** What the page sent in its last save. */
function lastSave(): unknown {
  return vi.mocked(saveCheckInChanges).mock.lastCall![0]
}

const ONE_ROUTE: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'pushup',
          name: 'Push-up',
          variant: 'Incline push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
          cues: ['Brace your core', 'Elbows at 45°'],
        },
        {
          id: 'plank',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 2, holdSec: 30, perSide: true },
          cues: [],
        },
        {
          id: 'finisher',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 3,
            restSec: 60,
            parts: [
              {
                id: 'burpee',
                name: 'Burpee',
                dose: { kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 0 },
                cues: ['Land softly'],
              },
              {
                id: 'jog',
                name: 'Jog in place',
                dose: { kind: 'duration', minutes: 1 },
              },
            ],
          },
          cues: [],
        },
      ],
    },
  ],
}

const TWO_ROUTES: SessionPlan = {
  routes: [
    {
      id: 'bw',
      name: 'Bodyweight',
      items: [{ id: 'squat', name: 'Air squat', dose: { kind: 'duration', minutes: 2 }, cues: [] }],
    },
    {
      id: 'wt',
      name: 'Weights',
      items: [
        {
          id: 'goblet',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60, weight: '25 lb' },
          cues: [],
        },
        { id: 'rdl', name: 'Romanian deadlift', dose: { kind: 'duration', minutes: 3 }, cues: [] },
      ],
    },
  ],
}

const MEDICAL_LINE = 'This plan is not medical advice.'

// The details column joins at lg; happy-dom's innerWidth (1024) would match it,
// so every test pins the width: phone by default, wide where a test says so.
// In rem like Tailwind's `lg:` (64rem), so a larger root font size moves both together.
const WIDE_QUERY = '(min-width: 64rem)'
const originalMatchMedia = window.matchMedia
let wide = false
const mediaListeners = new Set<() => void>()

function setWide(next: boolean): void {
  wide = next
  act(() => mediaListeners.forEach((notify) => notify()))
}

beforeEach(() => {
  wide = false
  mediaListeners.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === WIDE_QUERY ? wide : false,
    media: query,
    addEventListener: (_type: string, fn: () => void) => mediaListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => mediaListeners.delete(fn),
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

/** Opens an item's details (one open at a time) and returns the details group. */
function openDetails(name: string): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: `Details, ${name}` }))
  return screen.getByRole('group', { name: `Details, ${name}` })
}

describe('SessionPlanView — one route', () => {
  it('shows the duration and item count with no route badge', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    const stats = screen.getByTestId('session-stats')
    expect(stats).toHaveTextContent('53 min')
    expect(stats).toHaveTextContent('3 items')
    expect(stats).not.toHaveTextContent('Main')
  })

  it('offers no route choice', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    // The check-in's per-item result groups are radiogroups too; only Route is a choice of route.
    expect(screen.queryByRole('radiogroup', { name: 'Route' })).not.toBeInTheDocument()
    expect(screen.queryByText('Chosen when you start.')).not.toBeInTheDocument()
  })

  it('lists items in order with a padded index, name, variant, dose and cues', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    const list = screen.getByRole('list', { name: 'Plan items' })
    const items = within(list).getAllByRole('listitem', { name: /./ })
    expect(items).toHaveLength(3)

    const first = items[0]!
    expect(first).toHaveTextContent('01')
    // The session page's item headings stay h3 (cybond-specs#8 left them alone).
    expect(within(first).getByRole('heading', { name: 'Push-up' }).tagName).toBe('H3')
    expect(first).toHaveTextContent('Incline push-up')
    expect(first).toHaveTextContent('3 sets of 5 to 8, rest 90 s')
    // Cues wait in the row's details, opened in place.
    expect(within(first).queryByText('Brace your core')).not.toBeInTheDocument()
    const details = openDetails('Push-up')
    expect(first).toContainElement(details)
    expect(within(details).getByText('Brace your core')).toBeInTheDocument()
    expect(within(details).getByText('Elbows at 45°')).toBeInTheDocument()

    expect(items[1]).toHaveTextContent('02')
    expect(items[1]).toHaveTextContent('2 holds of 30 s each side')
  })

  it("lists a circuit's parts with their own doses and cues", () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    const circuit = screen.getByRole('listitem', { name: 'Finisher' })
    expect(circuit).toHaveTextContent('03')
    expect(circuit).toHaveTextContent('3 rounds, rest 60 s')
    const parts = within(openDetails('Finisher')).getByRole('list', { name: 'Finisher parts' })
    expect(parts).toHaveTextContent('Burpee')
    expect(parts).toHaveTextContent('1 set of 10')
    expect(parts).toHaveTextContent('Land softly')
    expect(parts).toHaveTextContent('Jog in place')
    expect(parts).toHaveTextContent('1 min')
  })

  it('shows the medical line under a plan', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    expect(screen.getByText(MEDICAL_LINE)).toBeInTheDocument()
  })

  it('leaves out the duration when the session has none', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={null}
      />,
    )
    expect(screen.getByTestId('session-stats')).not.toHaveTextContent('min')
  })
})

describe('SessionPlanView — two routes', () => {
  it('offers a labelled route radio group, first route chosen, with helper text', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={40}
      />,
    )
    const group = screen.getByRole('radiogroup', { name: 'Route' })
    expect(group).toHaveAccessibleDescription('Chosen when you start.')
    expect(within(group).getByRole('radio', { name: 'Bodyweight' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(group).getByRole('radio', { name: 'Weights' })).toHaveAttribute(
      'aria-checked',
      'false',
    )
  })

  it('shows the chosen route as a badge with its own item count and list', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={40}
      />,
    )
    const stats = screen.getByTestId('session-stats')
    expect(stats).toHaveTextContent('1 item')
    expect(within(stats).getByText('Bodyweight')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Air squat' })).toBeInTheDocument()
  })

  it('swaps the list, count and badge when another route is chosen', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={40}
      />,
    )

    await user.click(screen.getByRole('radio', { name: 'Weights' }))

    expect(screen.getByRole('radio', { name: 'Weights' })).toHaveAttribute('aria-checked', 'true')
    const stats = screen.getByTestId('session-stats')
    expect(stats).toHaveTextContent('2 items')
    expect(within(stats).getByText('Weights')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Goblet squat' })).toBeInTheDocument()
    expect(screen.getByText('3 sets of 8 at 25 lb, rest 60 s')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Air squat' })).not.toBeInTheDocument()
  })

  it('keeps a route chosen when the chosen one is clicked again', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={40}
      />,
    )

    await user.click(screen.getByRole('radio', { name: 'Bodyweight' }))

    expect(screen.getByRole('radio', { name: 'Bodyweight' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByRole('heading', { name: 'Air squat' })).toBeInTheDocument()
  })
})

describe('SessionPlanView — free-text plan ids', () => {
  const PLAN: SessionPlan = {
    routes: [
      {
        id: 'main route',
        name: 'Main',
        items: [
          {
            id: 'goblet squat',
            name: 'Goblet squat',
            dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 },
            cues: ['Breathe', 'Chest tall', 'Breathe'],
          },
        ],
      },
    ],
  }

  it('names each item by its heading even when its id holds a space', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={PLAN}
        durationMin={30}
      />,
    )
    expect(screen.getByRole('listitem', { name: 'Goblet squat' })).toBeInTheDocument()
  })

  it('renders repeated cues once each', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={PLAN}
        durationMin={30}
      />,
    )
    expect(within(openDetails('Goblet squat')).getAllByText('Breathe')).toHaveLength(2)
  })
})

describe('SessionPlanView — refreshed plan', () => {
  it('falls back to the first route when the chosen route no longer exists', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={40}
      />,
    )
    await user.click(screen.getByRole('radio', { name: 'Weights' }))

    rerender(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={40}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Push-up' })).toBeInTheDocument()
    expect(screen.getByTestId('session-stats')).toHaveTextContent('3 items')
  })
})

describe('SessionPlanView — no plan', () => {
  it('shows an empty state and no medical line', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.getByText('No session plan yet')).toBeInTheDocument()
    expect(
      screen.getByText('Write one here or ask Cy, with the exercises and how much of each.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(MEDICAL_LINE)).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Plan items' })).not.toBeInTheDocument()
  })

  async function askCyPrefill(title: string, startAt: string | null): Promise<unknown> {
    const user = userEvent.setup()
    const opened: unknown[] = []
    const listener = (event: Event): void => {
      opened.push((event as CustomEvent<unknown>).detail)
    }
    window.addEventListener('open-chat', listener)
    render(
      <SessionPlanView
        canCheckIn={startAt !== null}
        eventId={EVENT_ID}
        title={title}
        startAt={startAt}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Ask Cy for a plan' }))
    window.removeEventListener('open-chat', listener)
    expect(opened).toHaveLength(1)
    return (opened[0] as { prefill?: unknown }).prefill
  }

  it('asks Cy for a plan naming the session and its local day', async () => {
    expect(await askCyPrefill(TITLE, START_AT)).toBe(
      'Can you write a session plan for "Strength" on Mon 30 Nov?',
    )
  })

  it('asks Cy for a plan by title alone when the session has no start', async () => {
    expect(await askCyPrefill('Mobility <b>flow</b>', null)).toBe(
      'Can you write a session plan for "Mobility <b>flow</b>"?',
    )
    // The title travels only as composer text, never as markup.
    expect(document.querySelector('b')).toBeNull()
  })

  it('links back to the calendar', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.getByRole('link', { name: 'Back to calendar' })).toHaveAttribute(
      'href',
      '/calendar',
    )
  })

  it('offers neither the Cy button nor the calendar link when there is a plan', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Ask Cy for a plan' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Back to calendar' })).not.toBeInTheDocument()
  })

  it('heads the empty state as an h2 with a decorative icon, centred in a dashed panel', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    const panel = screen.getByTestId('session-no-plan')
    expect(
      within(panel).getByRole('heading', { level: 2, name: 'No session plan yet' }),
    ).toBeInTheDocument()
    expect(panel).toHaveClass('border-dashed', 'items-center')
    expect(panel.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  // The duration is header meta: 8px under the title block (the page's 24px
  // rhythm less 16), not a line floating between header and content.
  it('pulls the stats line up into the header rhythm', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.getByTestId('session-stats')).toHaveClass('-mt-4')
  })

  it('still shows the duration', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.getByTestId('session-stats')).toHaveTextContent('30 min')
  })

  it('renders no stats line when there is neither a plan nor a duration', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={null}
      />,
    )
    expect(screen.queryByTestId('session-stats')).not.toBeInTheDocument()
  })
})

const TIMED: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'wall',
          name: 'Wall sit',
          dose: { kind: 'hold', holds: 2, holdSec: 30, restSec: 20 },
          cues: [],
        },
        {
          id: 'push',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 10, restSec: 0 },
          cues: [],
        },
        {
          id: 'side',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 1, holdSec: 30, perSide: true },
          cues: [],
        },
        { id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 1 }, cues: [] },
      ],
    },
    {
      id: 'alt',
      name: 'Alternative',
      items: [{ id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

const UNTIMED: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'push',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 10, restSec: 0 },
          cues: [],
        },
      ],
    },
  ],
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

function item(name: string): HTMLElement {
  return screen.getByRole('listitem', { name })
}

function announcer(): HTMLElement {
  return screen.getByRole('status')
}

describe('SessionPlanView — timers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(unlockTimerAudio).mockClear()
    vi.mocked(playSegmentCue).mockClear()
    vi.mocked(playDoneCue).mockClear()
    vi.mocked(playStartCue).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    window.localStorage.clear()
  })

  it('gives each item with a time a Start control showing its total, and none to an item without', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )

    // 30 + 20 rest + 30.
    expect(within(item('Wall sit')).getByText('1:20')).toBeInTheDocument()
    expect(
      within(item('Wall sit')).getByRole('button', { name: 'Start timer, Wall sit' }),
    ).toBeInTheDocument()
    // 30 left + 5 switch + 30 right.
    expect(within(item('Side plank')).getByText('1:05')).toBeInTheDocument()
    expect(within(item('Walk')).getByText('1:00')).toBeInTheDocument()
    expect(
      within(item('Push-up')).queryByRole('button', { name: /^Start timer/ }),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
  })

  it('opens and starts the timer from its Start control, unlocking audio inside the click', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))

    const panel = within(item('Wall sit')).getByRole('group', { name: 'Timer, Wall sit' })
    expect(panel).toHaveTextContent('Get ready')
    expect(unlockTimerAudio).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Start timer, Wall sit' })).not.toBeInTheDocument()
    expect(announcer()).toHaveTextContent('Get ready, Wall sit')
  })

  it('announces each segment change once, plays its cue, and stays quiet between changes', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))

    advance(5000)
    expect(announcer()).toHaveTextContent('Hold 1 of 2')
    expect(playSegmentCue).toHaveBeenCalledWith(GET_READY_SEGMENT, {
      label: 'Hold 1 of 2',
      seconds: 30,
      kind: 'work',
    })

    advance(3000)
    expect(announcer()).toHaveTextContent('Hold 1 of 2')
    expect(playSegmentCue).toHaveBeenCalledTimes(1)

    advance(27_000)
    expect(announcer()).toHaveTextContent('Rest 20 s')
  })

  it('announces the switch-sides cue', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Side plank' }))

    advance(35_000)

    expect(announcer()).toHaveTextContent('Switch sides')
  })

  it('announces and sounds the end', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))

    advance(85_000)

    expect(announcer()).toHaveTextContent('Done')
    expect(playDoneCue).toHaveBeenCalledTimes(1)
  })

  it('runs one timer at a time: starting another resets the first', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))
    advance(6000)

    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Side plank' }))

    expect(screen.queryByRole('group', { name: 'Timer, Wall sit' })).not.toBeInTheDocument()
    expect(within(item('Wall sit')).getByText('1:20')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Timer, Side plank' })).toHaveTextContent('Get ready')
    expect(screen.getAllByRole('timer')).toHaveLength(1)
  })

  it('mutes the cues but keeps the announcements, and remembers the choice', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    const mute = screen.getByRole('button', { name: 'Mute timer sounds' })
    expect(mute).toHaveAttribute('aria-pressed', 'false')
    expect(mute).toHaveClass('min-w-11')

    fireEvent.click(mute)
    expect(mute).toHaveAttribute('aria-pressed', 'true')
    expect(window.localStorage.getItem(TIMER_MUTE_STORAGE_KEY)).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    advance(5000)
    expect(announcer()).toHaveTextContent('Go')
    advance(60_000)
    expect(announcer()).toHaveTextContent('Done')
    expect(playSegmentCue).not.toHaveBeenCalled()
    expect(playDoneCue).not.toHaveBeenCalled()
  })

  it('walks the session: Start session opens the first timer, Next item the next timed item', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }))
    expect(screen.getByRole('group', { name: 'Timer, Wall sit' })).toBeInTheDocument()

    // Push-up has no timer, so the walk skips it.
    fireEvent.click(screen.getByRole('button', { name: 'Next item, Side plank' }))
    expect(screen.queryByRole('group', { name: 'Timer, Wall sit' })).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Timer, Side plank' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next item, Walk' }))
    expect(screen.getByRole('group', { name: 'Timer, Walk' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Next item/ })).not.toBeInTheDocument()
    expect(unlockTimerAudio).toHaveBeenCalledTimes(3)
  })

  it('restarts the first timer when Start session is pressed again', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }))
    advance(10_000)

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }))

    expect(screen.getByRole('group', { name: 'Timer, Wall sit' })).toHaveTextContent('Get ready')
  })

  it('closes the open timer when the route changes', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))

    fireEvent.click(screen.getByRole('radio', { name: 'Alternative' }))

    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start timer, Jog' })).toBeInTheDocument()
  })

  it('plays the start tone when a timer opens, unless muted', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    expect(playStartCue).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Mute timer sounds' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))
    expect(playStartCue).toHaveBeenCalledTimes(1)
  })

  it('announces Get ready and sounds the start again when a finished timer restarts', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    advance(65_000)
    expect(announcer()).toHaveTextContent('Done')

    fireEvent.click(screen.getByRole('button', { name: 'Restart timer, Walk' }))

    expect(announcer()).toHaveTextContent('Get ready, Walk')
    expect(playStartCue).toHaveBeenCalledTimes(2)
    expect(unlockTimerAudio).toHaveBeenCalledTimes(2)
  })

  it('re-announces the same text as a fresh node, after Reset then Start', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    const first = announcer().firstElementChild
    expect(first).toHaveTextContent('Get ready, Walk')

    fireEvent.click(screen.getByRole('button', { name: 'Reset timer, Walk' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))

    const second = announcer().firstElementChild
    expect(second).toHaveTextContent('Get ready, Walk')
    expect(second).not.toBe(first)
  })

  it('unlocks audio without a new run when resuming', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pause timer, Walk' }))

    fireEvent.click(screen.getByRole('button', { name: 'Resume timer, Walk' }))

    expect(unlockTimerAudio).toHaveBeenCalledTimes(2)
    expect(playStartCue).toHaveBeenCalledTimes(1)
  })

  it('offers no session start or mute when nothing in the plan is timed', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={UNTIMED}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Start session' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mute timer sounds' })).not.toBeInTheDocument()
  })

  it('offers no session start without a plan', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Start session' })).not.toBeInTheDocument()
  })
})

describe('SessionPlanView — hydration', () => {
  afterEach(() => {
    window.localStorage.clear()
    document.body.innerHTML = ''
  })

  it('hydrates without a mismatch when a mute choice is stored, then shows it', async () => {
    const view = (
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />
    )
    // A real server cannot see the browser's storage, so render the HTML first.
    const container = document.createElement('div')
    container.innerHTML = renderToString(view)
    document.body.appendChild(container)
    window.localStorage.setItem(TIMER_MUTE_STORAGE_KEY, '1')
    const onRecoverableError = vi.fn()

    const root = await act(async () => hydrateRoot(container, view, { onRecoverableError }))

    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Mute timer sounds' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    act(() => root.unmount())
  })
})

describe('SessionPlanView — check-in', () => {
  beforeEach(() => {
    vi.mocked(saveCheckInChanges).mockReset()
    vi.mocked(saveCheckInChanges).mockImplementation(storesWhatWasSent)
  })

  /** The sticky bar: Save check-in, its status and its error. */
  function checkIn(): HTMLElement {
    return screen.getByRole('group', { name: 'Session actions' })
  }

  /** An item's row with its details open (result in the row, fields in the details). */
  function checkInItem(name: string): HTMLElement {
    const row = screen.getByRole('listitem', { name })
    if (within(row).queryByRole('group', { name: `Details, ${name}` }) === null) {
      fireEvent.click(within(row).getByRole('button', { name: `Details, ${name}` }))
    }
    return row
  }

  function stats(): HTMLElement {
    return screen.getByTestId('session-stats')
  }

  // cybond-specs#5: Cy can run a session only while it can still be checked in.
  describe('Walk me through it', () => {
    const start = (): HTMLElement | null =>
      screen.queryByRole('button', { name: 'Walk me through it' })

    function view(props: Partial<React.ComponentProps<typeof SessionPlanView>> = {}): void {
      render(
        <SessionPlanView
          canCheckIn
          eventId={EVENT_ID}
          title={TITLE}
          startAt={START_AT}
          checkIn={null}
          plan={ONE_ROUTE}
          durationMin={30}
          {...props}
        />,
      )
    }

    it('is offered above the items of a planned session not checked in yet', () => {
      view()
      const button = start()
      expect(button).toHaveClass('h-11')
      expect(
        button!.compareDocumentPosition(item('Push-up')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    it('is not offered without a plan', () => {
      view({ plan: null })
      expect(start()).toBeNull()
    })

    it('is not offered when the session cannot be checked in', () => {
      view({ canCheckIn: false })
      expect(start()).toBeNull()
    })

    it('is not offered on a session already checked in', () => {
      view({ checkIn: { updatedAt: READ_AT, routeId: 'main', results: [] } })
      expect(start()).toBeNull()
    })

    it('goes away once the check-in is saved here', async () => {
      view({ plan: TWO_ROUTES })
      fireEvent.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Done' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
      expect(await within(stats()).findByText('Checked in')).toBeInTheDocument()
      expect(start()).toBeNull()
    })
  })

  it('puts each result in its row and the save in the bar, with no badge before a check-in', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('region', { name: 'Check in' })).not.toBeInTheDocument()
    expect(
      within(item('Air squat')).getByRole('radiogroup', { name: 'Result, Air squat' }),
    ).toBeInTheDocument()
    expect(within(checkIn()).getByRole('button', { name: 'Save check-in' })).toHaveClass('h-11')
    expect(within(stats()).queryByText('Checked in')).not.toBeInTheDocument()
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('switches with the route chooser and saves the chosen route, then shows the badge', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    expect(screen.queryByRole('listitem', { name: 'Air squat' })).not.toBeInTheDocument()
    expect(within(checkInItem('Goblet squat')).getByLabelText('Weight')).toHaveValue('25 lb')

    await user.click(within(checkInItem('Goblet squat')).getByRole('radio', { name: 'Done' }))
    await user.click(
      within(checkInItem('Romanian deadlift')).getByRole('radio', { name: 'Skipped' }),
    )
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))

    expect(saveCheckInChanges).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      routeId: 'wt',
      routeChanged: true,
      results: [
        {
          itemId: 'goblet',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 8, 8], weight: '25 lb' },
        },
        { itemId: 'rdl', status: 'skipped' },
      ],
      changed: [
        { itemId: 'goblet', fields: ['status'] },
        { itemId: 'rdl', fields: ['status'] },
      ],
    })
    expect(await within(checkIn()).findByText('Saved.')).toBeInTheDocument()
    expect(within(stats()).getByText('Checked in')).toBeInTheDocument()
  })

  it('opens on the saved route, prefilled from the saved check-in, with the badge', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{
          updatedAt: READ_AT,
          routeId: 'wt',
          results: [
            {
              itemId: 'goblet',
              status: 'partial',
              actual: { kind: 'sets', reps: [8, 6, 4], weight: '30 lb' },
              note: 'Grip',
            },
          ],
        }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    expect(screen.getByRole('radio', { name: 'Weights' })).toHaveAttribute('aria-checked', 'true')
    const goblet = checkInItem('Goblet squat')
    expect(within(goblet).getByRole('radio', { name: 'Partly' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(goblet).getByLabelText('Set 3')).toHaveValue('4')
    expect(within(goblet).getByLabelText('Weight')).toHaveValue('30 lb')
    expect(within(goblet).getByLabelText('Note (optional)')).toHaveValue('Grip')
    // An item the saved check-in lacks starts from the plan, unchosen.
    expect(
      within(checkInItem('Romanian deadlift')).getByRole('radio', { name: 'Done' }),
    ).toHaveAttribute('aria-checked', 'false')
    expect(within(stats()).getByText('Checked in')).toBeInTheDocument()
    // The saved check-in leaves Romanian deadlift out, so the route is not fully saved.
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('reads a saved check-in with no route as the first route', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{
          updatedAt: READ_AT,
          routeId: null,
          results: [{ itemId: 'squat', status: 'skipped' }],
        }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    expect(
      within(checkInItem('Air squat')).getByRole('radio', { name: 'Skipped' }),
    ).toHaveAttribute('aria-checked', 'true')
    expect(within(checkIn()).getByText('Saved.')).toBeInTheDocument()
  })

  it('opens on the first route when the saved route is gone from the plan', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{ updatedAt: READ_AT, routeId: 'gone', results: [] }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    expect(screen.getByRole('radio', { name: 'Bodyweight' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(stats()).getByText('Checked in')).toBeInTheDocument()
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('is unsaved after an edit or on another route, and keeps each route draft', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{
          updatedAt: READ_AT,
          routeId: 'bw',
          results: [{ itemId: 'squat', status: 'done', actual: { kind: 'duration', minutes: 2 } }],
        }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
    await user.click(within(checkInItem('Goblet squat')).getByRole('radio', { name: 'Partly' }))

    await user.click(screen.getByRole('radio', { name: 'Bodyweight' }))
    expect(within(checkIn()).getByText('Saved.')).toBeInTheDocument()
    await user.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Partly' }))
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    expect(
      within(checkInItem('Goblet squat')).getByRole('radio', { name: 'Partly' }),
    ).toHaveAttribute('aria-checked', 'true')
  })

  it('names what was changed here, shows what is stored, and counts from that next', async () => {
    const user = userEvent.setup()
    const gobletWith = (weight: string): CheckInResults[number] => ({
      itemId: 'goblet',
      status: 'done',
      actual: { kind: 'sets', reps: [8, 8, 8], weight },
    })
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{
          updatedAt: READ_AT,
          routeId: 'wt',
          results: [gobletWith('25 lb'), { itemId: 'rdl', status: 'skipped' }],
        }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    const save = screen.getByRole('button', { name: 'Save check-in' })
    const note = within(checkInItem('Goblet squat')).getByLabelText('Note (optional)')
    await user.type(note, 'Slow')
    // Another page raised the weight and noted the deadlift since this one loaded.
    const raised = { ...gobletWith('30 lb'), note: 'Slow' }
    vi.mocked(saveCheckInChanges).mockResolvedValueOnce(
      answerWith([raised, { itemId: 'rdl', status: 'skipped', note: 'Back' }]),
    )
    await user.click(save)

    expect(lastSave()).toMatchObject({
      routeChanged: false,
      changed: [{ itemId: 'goblet', fields: ['note'] }],
    })
    expect(await within(checkIn()).findByText('Saved.')).toBeInTheDocument()
    expect(within(checkInItem('Goblet squat')).getByLabelText('Weight')).toHaveValue('30 lb')
    const deadlift = within(checkInItem('Romanian deadlift'))
    expect(deadlift.getByLabelText('Note (optional)')).toHaveValue('Back')

    await user.click(deadlift.getByRole('radio', { name: 'Partly' }))
    await user.click(save)
    expect(lastSave()).toMatchObject({
      results: [raised, { itemId: 'rdl', status: 'partial', note: 'Back' }],
      changed: [{ itemId: 'rdl', fields: ['status'] }],
    })
  })

  it('counts a route as chosen here until it is saved', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={{ updatedAt: READ_AT, routeId: 'wt', results: [] }}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('radio', { name: 'Bodyweight' }))
    await user.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Done' }))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await user.click(save)
    expect(lastSave()).toMatchObject({ routeId: 'bw', routeChanged: true })
    await user.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Partly' }))
    await user.click(save)
    expect(lastSave()).toMatchObject({ routeId: 'bw', routeChanged: false })
  })

  it('stays unsaved when an item is edited while the save is in flight', async () => {
    const user = userEvent.setup()
    let resolve: (value: Awaited<ReturnType<typeof saveCheckInChanges>>) => void = () => {}
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    await user.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Done' }))
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(within(checkIn()).getByText('Saving…')).toBeInTheDocument()

    await user.click(within(checkInItem('Air squat')).getByRole('radio', { name: 'Partly' }))
    await act(async () =>
      resolve(answerWith([{ itemId: 'squat', status: 'done', note: 'From the phone' }])),
    )

    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
    // What changed meanwhile stays; the rest shows what is stored.
    const squat = checkInItem('Air squat')
    expect(within(squat).getByRole('radio', { name: 'Partly' })).toBeChecked()
    expect(within(squat).getByLabelText('Note (optional)')).toHaveValue('From the phone')
    // The save itself landed, so the session is checked in.
    expect(within(stats()).getByText('Checked in')).toBeInTheDocument()
  })

  const SAVED_WEIGHTS: SavedCheckIn = {
    updatedAt: READ_AT,
    routeId: 'wt',
    results: [
      {
        itemId: 'goblet',
        status: 'done',
        actual: { kind: 'sets', reps: [8, 8, 7], weight: '25 lb' },
      },
      { itemId: 'rdl', status: 'skipped' },
    ],
  }

  it('shows Saved for a saved check-in that covers every item of the route', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={SAVED_WEIGHTS}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    expect(within(checkIn()).getByText('Saved.')).toBeInTheDocument()
  })

  it('opens unsaved when the plan changed since the save (more sets, or another kind)', () => {
    const weights = TWO_ROUTES.routes[1]!
    const goblet = weights.items[0]!
    const grown: SessionPlan = {
      routes: [
        TWO_ROUTES.routes[0]!,
        {
          ...weights,
          items: [{ ...goblet, dose: { ...goblet.dose, sets: 4 } as Dose }, weights.items[1]!],
        },
      ],
    }
    const { unmount } = render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={SAVED_WEIGHTS}
        plan={grown}
        durationMin={30}
      />,
    )
    // Set 4 prefills from the plan, so the draft is not what was saved.
    expect(within(checkInItem('Goblet squat')).getByLabelText('Set 4')).toHaveValue('8')
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
    unmount()

    const held: SessionPlan = {
      routes: [
        TWO_ROUTES.routes[0]!,
        {
          ...weights,
          items: [{ ...goblet, dose: { kind: 'hold', holds: 3, holdSec: 30 } }, weights.items[1]!],
        },
      ],
    }
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={SAVED_WEIGHTS}
        plan={held}
        durationMin={30}
      />,
    )
    expect(within(checkIn()).getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('explains, instead of a form, that a session with no time cannot be checked in', () => {
    render(
      <SessionPlanView
        canCheckIn={false}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={null}
      />,
    )
    expect(
      screen.getByText("This session has no time, so it can't be checked in."),
    ).toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: /^Result/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save check-in' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('offers no check-in without a plan', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('group', { name: 'Session actions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save check-in' })).not.toBeInTheDocument()
  })
})

describe('SessionPlanView — a finished timer marks its item done', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function result(itemName: string, label: string): HTMLElement {
    return within(screen.getByRole('radiogroup', { name: `Result, ${itemName}` })).getByRole(
      'radio',
      { name: label },
    )
  }

  it('marks an unchosen item Done when its timer finishes', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))
    advance(84_000)
    expect(result('Wall sit', 'Done')).toHaveAttribute('aria-checked', 'false')

    advance(1000)

    expect(result('Wall sit', 'Done')).toHaveAttribute('aria-checked', 'true')
    expect(result('Side plank', 'Done')).toHaveAttribute('aria-checked', 'false')
    // A saved check-in has every result chosen, so the hand-off can never unsave one.
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
  })

  it("never overrides the user's own choice", () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    fireEvent.click(result('Wall sit', 'Partly'))
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Wall sit' }))

    advance(85_000)

    expect(result('Wall sit', 'Partly')).toHaveAttribute('aria-checked', 'true')
    expect(result('Wall sit', 'Done')).toHaveAttribute('aria-checked', 'false')
  })
})

const DIAGRAMS: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'pullup',
          name: 'Pull-up',
          dose: { kind: 'hold', holds: 1, holdSec: 20 },
          cues: [],
          diagram: PULL_UP_DIAGRAM,
        },
        {
          id: 'walk',
          name: 'Walk',
          dose: { kind: 'duration', minutes: 1 },
          cues: [],
        },
        {
          id: 'finisher',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 1,
            parts: [
              {
                id: 'squat',
                name: 'Squat',
                dose: { kind: 'duration', minutes: 1 },
                diagram: SQUAT_DIAGRAM,
              },
              { id: 'jog', name: 'Jog in place', dose: { kind: 'duration', minutes: 1 } },
            ],
          },
          cues: [],
        },
      ],
    },
  ],
}

function renderDiagrams(): void {
  render(
    <SessionPlanView
      canCheckIn
      eventId={EVENT_ID}
      title={TITLE}
      startAt={START_AT}
      checkIn={null}
      plan={DIAGRAMS}
      durationMin={30}
    />,
  )
}

// The diagram's view box; the panel's icons are svgs too.
const DIAGRAM_SVG = 'svg[viewBox="0 0 100 100"]'

describe('SessionPlanView — diagrams', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("shows a 64 px thumbnail in an item's open details, not in its closed row", () => {
    renderDiagrams()
    expect(within(item('Pull-up')).queryByRole('img')).not.toBeInTheDocument()
    const picture = within(openDetails('Pull-up')).getByRole('img', { name: PULL_UP_DIAGRAM.alt })
    expect(picture).toHaveClass('size-16')
  })

  it('shows no picture on an item without a diagram', () => {
    renderDiagrams()
    expect(within(openDetails('Walk')).queryByRole('img')).not.toBeInTheDocument()
    expect(within(openDetails('Finisher')).getAllByRole('img')).toHaveLength(1)
  })

  it('shows a 40 px thumbnail beside each circuit part with a diagram', () => {
    renderDiagrams()
    const parts = within(openDetails('Finisher')).getByRole('list', { name: 'Finisher parts' })
    const [squat, jog] = within(parts).getAllByRole('listitem')
    expect(within(squat!).getByRole('img', { name: SQUAT_DIAGRAM.alt })).toHaveClass('size-10')
    expect(within(jog!).queryByRole('img')).not.toBeInTheDocument()
  })

  it("shows the larger diagram in the item's open timer, and none for an item without", () => {
    renderDiagrams()
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Pull-up' }))
    const panel = screen.getByRole('group', { name: 'Timer, Pull-up' })
    // With the details closed, the timer's copy is the only one, so it is named.
    const large = within(panel).getByRole('img', { name: PULL_UP_DIAGRAM.alt })
    expect(large).toHaveClass('max-w-40')

    // Open, the thumbnail names it, so the large copy goes quiet: announced once.
    openDetails('Pull-up')
    expect(panel.querySelector(DIAGRAM_SVG)).toHaveAttribute('aria-hidden', 'true')
    expect(within(item('Pull-up')).getAllByRole('img', { name: PULL_UP_DIAGRAM.alt })).toHaveLength(
      1,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Walk' }))
    expect(screen.getByRole('group', { name: 'Timer, Walk' }).querySelector(DIAGRAM_SVG)).toBeNull()
  })

  it('stacks each picture above its text on phones so the text keeps its width', () => {
    renderDiagrams()
    const pullUp = within(openDetails('Pull-up')).getByRole('img')
    expect(pullUp.parentElement).toHaveClass('flex-col', 'sm:flex-row')
    const parts = within(openDetails('Finisher')).getByRole('list', { name: 'Finisher parts' })
    const [squat] = within(parts).getAllByRole('listitem')
    expect(squat).toHaveClass('flex-col', 'sm:flex-row')
  })

  it('renders no picture for items without diagrams', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={53}
      />,
    )
    expect(screen.queryAllByRole('img')).toHaveLength(0)
  })
})

function renderOneRoute(overrides: { readonly canCheckIn?: boolean } = {}): void {
  render(
    <SessionPlanView
      canCheckIn={overrides.canCheckIn ?? true}
      eventId={EVENT_ID}
      title={TITLE}
      startAt={START_AT}
      checkIn={null}
      plan={ONE_ROUTE}
      durationMin={53}
    />,
  )
}

describe('SessionPlanView — row details', () => {
  it('is a disclosure per row, closed at first, pointing at its details only while open', () => {
    renderOneRoute()
    const toggle = screen.getByRole('button', { name: 'Details, Push-up' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).not.toHaveAttribute('aria-controls')
    expect(toggle).toHaveClass('h-11')
    expect(screen.queryByRole('group', { name: /^Details/ })).not.toBeInTheDocument()

    fireEvent.click(toggle)
    const details = screen.getByRole('group', { name: 'Details, Push-up' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAttribute('aria-controls', details.id)

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('group', { name: 'Details, Push-up' })).not.toBeInTheDocument()
  })

  it('keeps one row open at a time', () => {
    renderOneRoute()
    openDetails('Push-up')
    openDetails('Side plank')
    expect(screen.queryByRole('group', { name: 'Details, Push-up' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('group', { name: /^Details/ })).toHaveLength(1)
  })

  it('holds the check-in fields for the open row', () => {
    renderOneRoute()
    const details = openDetails('Side plank')
    expect(within(details).getByRole('group', { name: 'Seconds held' })).toBeInTheDocument()
    expect(within(details).getByLabelText('Note (optional)')).toBeInTheDocument()
  })

  it('offers no Details on a row with nothing to show when it cannot be checked in', () => {
    renderOneRoute({ canCheckIn: false })
    // Side plank has no cues, picture or parts; Push-up has cues.
    expect(screen.queryByRole('button', { name: 'Details, Side plank' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Details, Push-up' })).toBeInTheDocument()
  })

  it('closes the open row when the route changes', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    openDetails('Air squat')
    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    await user.click(screen.getByRole('radio', { name: 'Bodyweight' }))
    expect(screen.queryByRole('group', { name: /^Details/ })).not.toBeInTheDocument()
  })
})

describe('SessionPlanView — details column on wide screens', () => {
  it('shows the first item beside the list until another is chosen, with its name', () => {
    renderOneRoute()
    setWide(true)
    const details = screen.getByRole('group', { name: 'Details, Push-up' })
    expect(screen.getByRole('list', { name: 'Plan items' })).not.toContainElement(details)
    expect(within(details).getByText('Push-up')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Details, Push-up' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Details, Finisher' }))
    expect(screen.getByRole('group', { name: 'Details, Finisher' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Details, Push-up' })).not.toBeInTheDocument()
  })

  // #215: in a short window the column is taller than what main shows, so it
  // caps itself between the top bar and the Cy fab's strip and scrolls inside.
  it('is a named region that caps its height and scrolls inside itself', () => {
    renderOneRoute()
    setWide(true)
    const column = screen.getByRole('region', { name: 'Exercise details' })
    expect(column).toContainElement(screen.getByRole('group', { name: 'Details, Push-up' }))
    expect(column).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-ring')
    expect(column).toHaveClass('lg:sticky', 'lg:top-(--details-top)', 'lg:overflow-y-auto')
    const cap = [...column.classList].find((name) => name.startsWith('lg:max-h-['))
    // The window less the top bar, the column's own top, the bar it publishes and the fab's strip.
    expect(cap).toContain('100dvh')
    expect(cap).toContain('var(--topbar-height)')
    expect(cap).toContain('var(--details-top)')
    expect(cap).toContain('var(--sticky-action-bar-height,0px)')
    expect(cap).toContain('var(--fab-clearance)')
  })

  // The column sticks near the top of main, where a fab dragged top right rests;
  // the fab hook publishes where that fab ends, and the column starts below it.
  it('starts below a top-right fab, and 16px under main otherwise', () => {
    renderOneRoute()
    setWide(true)
    const column = screen.getByRole('region', { name: 'Exercise details' })
    const start = [...column.classList].find((name) => name.startsWith('lg:[--details-top:'))
    expect(start).toContain('--spacing(4)')
    expect(start).toContain('var(--fab-top-clearance,0px)')
    expect(start).toContain('var(--topbar-height)')
  })

  // `outline-none` would drop the focus ring in forced-colors mode, where
  // box-shadow rings are not drawn; `outline-hidden` keeps a transparent
  // outline that the forced-colors palette paints.
  it('keeps a focus outline in forced-colors mode', () => {
    renderOneRoute()
    setWide(true)
    const column = screen.getByRole('region', { name: 'Exercise details' })
    expect(column).toHaveClass('focus-visible:outline-hidden')
    expect(column).not.toHaveClass('focus-visible:outline-none')
  })

  // A scroller needs a tab stop only while it scrolls; one that fits all its
  // content has nothing to reach by keyboard.
  describe('tab stop', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    function measure(scrollHeight: number, clientHeight: number): void {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight)
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight)
    }

    it('is not a tab stop when its content fits', () => {
      measure(300, 300)
      renderOneRoute()
      setWide(true)
      expect(screen.getByRole('region', { name: 'Exercise details' })).not.toHaveAttribute(
        'tabindex',
      )
    })

    it('is a tab stop when its content scrolls', () => {
      measure(900, 300)
      renderOneRoute()
      setWide(true)
      expect(screen.getByRole('region', { name: 'Exercise details' })).toHaveAttribute(
        'tabindex',
        '0',
      )
    })
  })

  it('starts another item at the top of the column', () => {
    renderOneRoute()
    setWide(true)
    const column = screen.getByRole('region', { name: 'Exercise details' })
    fireEvent.click(screen.getByRole('button', { name: 'Details, Finisher' }))
    // A fresh box: the scroll offset of the last item does not carry over.
    expect(screen.getByRole('region', { name: 'Exercise details' })).not.toBe(column)
  })

  it('keeps the region for the hint when no row is open', () => {
    renderOneRoute()
    setWide(true)
    fireEvent.click(screen.getByRole('button', { name: 'Details, Push-up' }))
    expect(screen.getByRole('region', { name: 'Exercise details' })).toHaveTextContent(
      'Open Details on an exercise to see it here.',
    )
  })

  it('edits the check-in from the column like from the row', () => {
    renderOneRoute()
    setWide(true)
    const details = screen.getByRole('group', { name: 'Details, Push-up' })
    fireEvent.change(within(details).getByLabelText('Set 1'), { target: { value: '4' } })
    expect(within(details).getByLabelText('Set 1')).toHaveValue('4')
  })

  it('shows cues but no check-in fields, in the row or the column, without a time', () => {
    render(
      <SessionPlanView
        canCheckIn={false}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={null}
        checkIn={null}
        plan={ONE_ROUTE}
        durationMin={null}
      />,
    )
    expect(within(openDetails('Push-up')).queryByRole('textbox')).not.toBeInTheDocument()
    setWide(true)
    const column = screen.getByRole('group', { name: 'Details, Push-up' })
    expect(screen.getByRole('list', { name: 'Plan items' })).not.toContainElement(column)
    expect(within(column).queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('says how to fill the column once its row is closed', () => {
    renderOneRoute()
    setWide(true)
    fireEvent.click(screen.getByRole('button', { name: 'Details, Push-up' }))
    expect(screen.queryByRole('group', { name: /^Details/ })).not.toBeInTheDocument()
    expect(screen.getByText('Open Details on an exercise to see it here.')).toBeInTheDocument()
  })

  it('leaves the column out when no row offers details', () => {
    render(
      <SessionPlanView
        canCheckIn={false}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={null}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={null}
      />,
    )
    setWide(true)
    expect(screen.queryByRole('button', { name: /^Details/ })).not.toBeInTheDocument()
    expect(
      screen.queryByText('Open Details on an exercise to see it here.'),
    ).not.toBeInTheDocument()
  })

  it('moves an open row into the column and back when the width changes', () => {
    renderOneRoute()
    const details = openDetails('Side plank')
    expect(item('Side plank')).toContainElement(details)
    setWide(true)
    expect(item('Side plank')).not.toContainElement(
      screen.getByRole('group', { name: 'Details, Side plank' }),
    )
    setWide(false)
    expect(item('Side plank')).toContainElement(
      screen.getByRole('group', { name: 'Details, Side plank' }),
    )
  })
})

describe('SessionPlanView — action bar', () => {
  beforeEach(() => {
    vi.mocked(saveCheckInChanges).mockReset()
    vi.mocked(saveCheckInChanges).mockImplementation(storesWhatWasSent)
  })

  function bar(): HTMLElement {
    return screen.getByRole('group', { name: 'Session actions' })
  }

  function renderPlan(): void {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
  }

  // The bar cancels the shell's md:pb-24 and the Cy fab lifts above it, so from
  // md the fab's strip is padding under the plan, above the bar (#215). The
  // bar is pushed to main's bottom edge instead of carrying a fixed margin: a
  // short plan shows no extra band, and the bar does not float mid-page.
  it('keeps the Cy fab clearance as padding under the plan from md', () => {
    renderPlan()
    expect(bar()).toHaveClass('mt-auto')
    expect(bar()).not.toHaveClass('md:mt-24')
    // The plan's own 24 px end gap gives way to the clearance (home-indicator inset included).
    expect(bar().previousElementSibling).toHaveClass('pb-6', 'md:pb-(--fab-clearance)')
  })

  it('leaves the fab clearance to the shell when there is no bar', () => {
    const { container } = render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={null}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('group', { name: 'Session actions' })).not.toBeInTheDocument()
    const plan = container.querySelector('[data-page-fill]')?.firstElementChild
    expect(plan).toHaveClass('pb-6')
    expect(plan).not.toHaveClass('md:pb-(--fab-clearance)')
  })

  it('fills main, so the bar can rest on its bottom edge', () => {
    renderPlan()
    expect(bar().parentElement).toHaveAttribute('data-page-fill')
  })

  it('holds Start session and Save check-in as 44 px buttons', () => {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TIMED}
        durationMin={30}
      />,
    )
    expect(within(bar()).getByRole('button', { name: 'Start session' })).toHaveClass('h-11')
    expect(within(bar()).getByRole('button', { name: 'Save check-in' })).toHaveClass('h-11')
    expect(within(bar()).getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('holds only Save check-in when nothing is timed, and nothing without a check-in', () => {
    const { unmount } = render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={UNTIMED}
        durationMin={30}
      />,
    )
    expect(within(bar()).getByRole('button', { name: 'Save check-in' })).toBeInTheDocument()
    expect(within(bar()).queryByRole('button', { name: 'Start session' })).not.toBeInTheDocument()
    unmount()

    render(
      <SessionPlanView
        canCheckIn={false}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={UNTIMED}
        durationMin={30}
      />,
    )
    expect(screen.queryByRole('group', { name: 'Session actions' })).not.toBeInTheDocument()
  })

  it('shows a draft problem in the bar, linked from its item, and opens that item', async () => {
    const user = userEvent.setup()
    renderOneRoute()
    await user.click(
      within(screen.getByRole('radiogroup', { name: 'Result, Push-up' })).getByRole('radio', {
        name: 'Done',
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))

    const alert = within(bar()).getByRole('alert')
    expect(alert).toHaveTextContent('Choose Done, Partly or Skipped for Side plank.')
    // The destructive TEXT tone: the base tone measures 3.7:1 on the dark card.
    expect(alert).toHaveClass('text-destructive-text')
    const sidePlank = screen.getByRole('radiogroup', { name: 'Result, Side plank' })
    expect(sidePlank).toHaveAttribute('aria-describedby', alert.id)
    expect(screen.getByRole('radiogroup', { name: 'Result, Push-up' })).not.toHaveAttribute(
      'aria-describedby',
    )
    expect(screen.getByRole('group', { name: 'Details, Side plank' })).toBeInTheDocument()
    expect(saveCheckInChanges).not.toHaveBeenCalled()

    // The next edit hides it.
    await user.click(within(sidePlank).getByRole('radio', { name: 'Skipped' }))
    expect(alert).toBeEmptyDOMElement()
    expect(sidePlank).not.toHaveAttribute('aria-describedby')
  })

  it('announces the same problem again as a fresh node', async () => {
    const user = userEvent.setup()
    renderOneRoute()
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await user.click(save)
    const first = within(screen.getByRole('alert')).getByText(/Choose Done/)
    await user.click(save)
    const second = within(screen.getByRole('alert')).getByText(/Choose Done/)
    expect(second).toHaveTextContent(first.textContent!)
    expect(second).not.toBe(first)
  })

  it('drops the error when the route changes', async () => {
    const user = userEvent.setup()
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={TWO_ROUTES}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('ignores a second press while a save is in flight, keeping focus on the button', async () => {
    const user = userEvent.setup()
    let resolve: (value: Awaited<ReturnType<typeof saveCheckInChanges>>) => void = () => {}
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={UNTIMED}
        durationMin={30}
      />,
    )
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await user.click(save)
    expect(save).toHaveAttribute('aria-disabled', 'true')
    expect(within(bar()).getByText('Saving…')).toBeInTheDocument()
    await user.click(save)
    expect(saveCheckInChanges).toHaveBeenCalledTimes(1)

    await act(async () =>
      resolve(
        answerWith([
          { itemId: 'push', status: 'done', actual: { kind: 'sets', reps: [10, 10, 10] } },
        ]),
      ),
    )
    expect(save).toHaveAttribute('aria-disabled', 'false')
    expect(save).toHaveFocus()
    expect(within(bar()).getByText('Saved.')).toBeInTheDocument()
  })
})

describe('SessionPlanView — goal values', () => {
  const DISTANCE_ID = '2c9d4a1e-6f3b-4d8a-9e7c-1b5a3f2d4c6e'
  const FIELDS = checkInMeasureFields(
    [{ id: DISTANCE_ID, name: 'Run distance', dimension: 'distance', freeUnit: null, saved: null }],
    DEFAULT_UNIT_PREFS,
  )
  const ONE_ITEM: SessionPlan = {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: [{ id: 'run', name: 'Run', dose: { kind: 'duration', minutes: 30 }, cues: [] }],
      },
    ],
  }

  beforeEach(() => {
    vi.mocked(saveCheckInChanges).mockReset()
    vi.mocked(saveCheckInChanges).mockImplementation(storesWhatWasSent)
    vi.mocked(logCheckInMeasures).mockReset()
    vi.mocked(logCheckInMeasures).mockResolvedValue({ data: { saved: 1 } })
  })

  function renderView(canCheckIn = true): void {
    render(
      <SessionPlanView
        canCheckIn={canCheckIn}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ITEM}
        durationMin={30}
        measureFields={FIELDS}
      />,
    )
  }

  it('shows "For your goals" only when the session can be checked in', () => {
    renderView(false)
    expect(screen.queryByRole('group', { name: 'For your goals' })).not.toBeInTheDocument()
  })

  it('saves the check-in, then the value; a refused value is sent again alone', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    await user.type(screen.getByRole('textbox', { name: 'Run distance (km)' }), '8')
    vi.mocked(logCheckInMeasures).mockResolvedValueOnce({ error: 'Too many requests' })
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Too many requests')).toBeInTheDocument()
    expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
    // The error can paint while the save is still pending ("Saving…").
    expect(await screen.findByText('Not saved yet.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
    expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
    expect(logCheckInMeasures).toHaveBeenLastCalledWith({
      eventId: EVENT_ID,
      entries: [{ measureId: DISTANCE_ID, value: 8, unit: 'km' }],
    })
  })

  it.each([
    ['the call failed', () => Promise.reject(new Error('network'))],
    ['the write failed', () => Promise.resolve({ error: 'Failed to save measures' })],
  ])('sends nothing more once a value may be stored: %s', async (_label, end) => {
    const user = userEvent.setup()
    vi.mocked(logCheckInMeasures).mockImplementationOnce(end)
    renderView()
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    const distance = screen.getByRole('textbox', { name: 'Run distance (km)' })
    await user.type(distance, '8')
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(screen.getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(screen.getByRole('button', { name: 'Save check-in' })).toHaveClass('opacity-50')
    expect(distance).toHaveValue('8')
    await user.clear(distance)
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument()
    expect(saveCheckInChanges).toHaveBeenCalledOnce()
    expect(logCheckInMeasures).toHaveBeenCalledOnce()
  })

  it('shows a newer value once the one typed here is saved, and keeps one that is not', async () => {
    const user = userEvent.setup()
    const page = (saved: number | null) => (
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={null}
        plan={ONE_ITEM}
        durationMin={30}
        measureFields={FIELDS.map((field) => ({
          ...field,
          initial: { ...field.initial, amount: saved === null ? '' : String(saved) },
        }))}
      />
    )
    const { rerender } = render(page(null))
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    const distance = screen.getByRole('textbox', { name: 'Run distance (km)' })
    await user.type(distance, '8')
    rerender(page(3))
    expect(distance).toHaveValue('8')
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
    rerender(page(12))
    expect(distance).toHaveValue('12')
    expect(screen.getByText('Saved.')).toBeInTheDocument()
  })

  it('reads "Not saved yet." again when a value changes after the save', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
    expect(logCheckInMeasures).not.toHaveBeenCalled()

    await user.type(screen.getByRole('textbox', { name: 'Run distance (km)' }), '8')
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Saved.')).toBeInTheDocument()
    // The route is saved as it is, so only the value goes.
    expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
    expect(logCheckInMeasures).toHaveBeenCalledTimes(1)
  })

  it('marks a refused value invalid, tied to the error', async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole('radio', { name: 'Done' }))
    const distance = screen.getByRole('textbox', { name: 'Run distance (km)' })
    await user.type(distance, '-2')
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Enter zero or more for Run distance')).toBeInTheDocument()
    expect(distance).toHaveAttribute('aria-invalid', 'true')
    expect(saveCheckInChanges).not.toHaveBeenCalled()
  })
})

describe('SessionPlanView — day check-in answer', () => {
  function renderWith(checkIn: SavedCheckIn | null, plan: SessionPlan | null = ONE_ROUTE): void {
    render(
      <SessionPlanView
        canCheckIn
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={checkIn}
        plan={plan}
        durationMin={53}
      />,
    )
  }

  it('reads "Did it" for a done whole-event check-in, with its note', () => {
    renderWith({
      updatedAt: READ_AT,
      routeId: null,
      results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'done', note: 'felt <b>strong</b>' }],
    })
    const line = screen.getByTestId('day-check-in-answer')
    expect(line).toHaveTextContent('Day check-in: Did it')
    expect(line.textContent).toBe('Day check-in: Did it · felt <b>strong</b>')
    expect(line.querySelector('b')).toBeNull()
  })

  it('reads "Didn\'t" for a skipped whole-event check-in without a note', () => {
    renderWith({
      updatedAt: READ_AT,
      routeId: null,
      results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped' }],
    })
    expect(screen.getByTestId('day-check-in-answer').textContent).toBe("Day check-in: Didn't")
  })

  it('shows it with no plan too', () => {
    renderWith(
      {
        updatedAt: READ_AT,
        routeId: null,
        results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'done' }],
      },
      null,
    )
    expect(screen.getByTestId('day-check-in-answer')).toHaveTextContent('Day check-in: Did it')
  })

  it('is absent for a route check-in', () => {
    renderWith({
      updatedAt: READ_AT,
      routeId: 'main',
      results: [{ itemId: 'pushup', status: 'done' }],
    })
    expect(screen.queryByTestId('day-check-in-answer')).not.toBeInTheDocument()
  })

  it('is absent without a check-in', () => {
    renderWith(null)
    expect(screen.queryByTestId('day-check-in-answer')).not.toBeInTheDocument()
  })
})

// Editing the plan by hand (cybond-specs#2): the session view's side of it. The
// editor's own behaviour is in plan-editor.test.tsx.
describe('SessionPlanView — editing the plan', () => {
  beforeEach(() => {
    saveSessionPlan.mockReset()
    saveSessionPlan.mockResolvedValue({ data: { success: true } })
    vi.mocked(saveCheckInChanges).mockReset()
    vi.mocked(saveCheckInChanges).mockImplementation(storesWhatWasSent)
  })

  function view(
    plan: SessionPlan | null,
    checkIn: SavedCheckIn | null = null,
    canCheckIn = true,
  ): React.JSX.Element {
    return (
      <SessionPlanView
        canCheckIn={canCheckIn}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={canCheckIn ? START_AT : null}
        checkIn={checkIn}
        plan={plan}
        durationMin={30}
      />
    )
  }

  function press(name: string): void {
    fireEvent.click(screen.getByRole('button', { name }))
  }

  function expand(name: string): void {
    const button = screen.getByRole('button', { name: `Edit, ${name}` })
    if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
  }

  function type(label: string, value: string): void {
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
  }

  function announced(): (string | null)[] {
    return screen.getAllByRole('status').map((region) => region.textContent)
  }

  function sent(): { readonly base: SessionPlan | null; readonly plan: SessionPlan } {
    expect(saveSessionPlan).toHaveBeenCalledTimes(1)
    return saveSessionPlan.mock.calls[0]![0] as {
      base: SessionPlan | null
      plan: SessionPlan
    }
  }

  /** Saves the open editor, then re-renders with what was sent, as the page's refresh does. */
  async function saveAndRefresh(
    rerender: (ui: React.ReactNode) => void,
    checkIn: SavedCheckIn | null = null,
  ): Promise<void> {
    await act(async () => press('Save plan'))
    expect(screen.queryByRole('list', { name: 'Exercises' })).not.toBeInTheDocument()
    rerender(view(sent().plan, checkIn))
  }

  describe('Edit plan', () => {
    it('sits in the Plan header before the mute toggle, 44 px high with an icon', () => {
      render(view(ONE_ROUTE))
      const edit = screen.getByRole('button', { name: 'Edit plan' })
      const mute = screen.getByRole('button', { name: 'Mute timer sounds' })

      expect(edit).toHaveClass('h-11')
      expect(edit.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
      expect(edit.compareDocumentPosition(mute) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('is there when the session cannot be checked in', () => {
      render(view(ONE_ROUTE, null, false))
      expect(screen.getByRole('button', { name: 'Edit plan' })).toBeInTheDocument()
    })

    it('puts the editor in place of the list, without mute, details or session actions', () => {
      wide = true
      render(view(ONE_ROUTE))
      expect(screen.getByRole('region', { name: 'Exercise details' })).toBeInTheDocument()

      press('Edit plan')

      expect(screen.getByRole('list', { name: 'Exercises' })).toBeInTheDocument()
      expect(screen.queryByRole('list', { name: 'Plan items' })).not.toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Exercise details' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Mute timer sounds' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Start session' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Save check-in' })).not.toBeInTheDocument()
      expect(screen.queryByText(/^Editing /)).not.toBeInTheDocument()
    })

    it('closes a running timer, which stays closed after Cancel', () => {
      render(view(TIMED))
      press('Start timer, Walk')
      expect(screen.getByRole('timer')).toBeInTheDocument()

      press('Edit plan')
      expect(screen.queryByRole('timer')).not.toBeInTheDocument()
      press('Cancel')

      expect(screen.queryByRole('timer')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Edit plan' })).toHaveFocus()
    })
  })

  describe('Write a plan', () => {
    it('is offered before Ask Cy when there is no plan', () => {
      render(view(null))
      const write = screen.getByRole('button', { name: 'Write a plan' })
      const ask = screen.getByRole('button', { name: 'Ask Cy for a plan' })

      expect(write.compareDocumentPosition(ask) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('opens the editor on one blank exercise', () => {
      render(view(null))

      press('Write a plan')

      const list = screen.getByRole('list', { name: 'Exercises' })
      expect(within(list).getAllByRole('listitem', { name: 'New exercise' })).toHaveLength(1)
      expect(list.children).toHaveLength(1)
      expect(screen.queryByText('No session plan yet')).not.toBeInTheDocument()
    })

    it('saves a first plan as one route named Main, from no base', async () => {
      const { rerender } = render(view(null))
      press('Write a plan')
      expand('New exercise')
      type('Name', 'Lunge')

      await saveAndRefresh(rerender)

      const { base, plan } = sent()
      expect(base).toBeNull()
      expect(plan).toEqual({
        routes: [
          {
            id: expect.any(String) as string,
            name: 'Main',
            items: [
              {
                id: expect.any(String) as string,
                name: 'Lunge',
                dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 },
                cues: [],
              },
            ],
          },
        ],
      })
      expect(screen.getByRole('listitem', { name: 'Lunge' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Edit plan' })).toHaveFocus()
      expect(announced()).toContain('Plan saved')
    })

    it('goes back to the empty panel on Cancel, focus on Write a plan', () => {
      render(view(null))
      press('Write a plan')

      press('Cancel')

      expect(screen.getByText('No session plan yet')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Write a plan' })).toHaveFocus()
      expect(saveSessionPlan).not.toHaveBeenCalled()
    })
  })

  describe('Skip session', () => {
    it('is not offered without a check-in form or a plan', () => {
      const { rerender } = render(view(ONE_ROUTE))
      expect(screen.getByRole('button', { name: 'Skip session' })).toBeInTheDocument()

      rerender(view(ONE_ROUTE, null, false))
      expect(screen.queryByRole('button', { name: 'Skip session' })).not.toBeInTheDocument()
      rerender(view(null))
      expect(screen.queryByRole('button', { name: 'Skip session' })).not.toBeInTheDocument()
    })

    it('marks every exercise Skipped and says so, without saving', () => {
      render(view(ONE_ROUTE))

      press('Skip session')

      for (const name of ['Push-up', 'Side plank', 'Finisher']) {
        const result = screen.getByRole('radiogroup', { name: `Result, ${name}` })
        expect(within(result).getByRole('radio', { name: 'Skipped' })).toBeChecked()
      }
      expect(announced()).toContain('All exercises marked skipped')
      expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
      expect(saveCheckInChanges).not.toHaveBeenCalled()
    })

    it('keeps the typed numbers, and saves only on Save check-in', async () => {
      render(view(ONE_ROUTE))
      const details = openDetails('Push-up')
      fireEvent.change(within(details).getByLabelText('Set 1'), { target: { value: '7' } })

      press('Skip session')
      const result = screen.getByRole('radiogroup', { name: 'Result, Push-up' })
      fireEvent.click(within(result).getByRole('radio', { name: 'Done' }))
      expect(screen.getByLabelText('Set 1')).toHaveValue('7')

      press('Skip session')
      await act(async () => press('Save check-in'))

      expect(saveCheckInChanges).toHaveBeenCalledWith({
        eventId: EVENT_ID,
        routeId: 'main',
        routeChanged: false,
        results: [
          { itemId: 'pushup', status: 'skipped' },
          { itemId: 'plank', status: 'skipped' },
          { itemId: 'finisher', status: 'skipped' },
        ],
        changed: [
          { itemId: 'pushup', fields: ['status'] },
          { itemId: 'plank', fields: ['status'] },
          { itemId: 'finisher', fields: ['status'] },
        ],
      })
      // The skip is stored without numbers; those typed here are still at hand.
      expect(screen.getByText('Saved.')).toBeInTheDocument()
      fireEvent.click(within(result).getByRole('radio', { name: 'Done' }))
      expect(screen.getByLabelText('Set 1')).toHaveValue('7')
    })

    it('marks only the chosen route', () => {
      render(view(TWO_ROUTES))

      press('Skip session')
      fireEvent.click(screen.getByRole('radio', { name: 'Weights' }))

      for (const name of ['Goblet squat', 'Romanian deadlift']) {
        const result = screen.getByRole('radiogroup', { name: `Result, ${name}` })
        expect(within(result).getByRole('radio', { name: 'Skipped' })).not.toBeChecked()
      }
    })
  })

  describe('check-in drafts after a plan save', () => {
    function result(name: string, label: string): HTMLElement {
      const group = screen.getByRole('radiogroup', { name: `Result, ${name}` })
      return within(group).getByRole('radio', { name: label })
    }

    function answer(name: string, firstField: string, value: string): void {
      fireEvent.click(result(name, 'Partly'))
      const details = openDetails(name)
      fireEvent.change(within(details).getByLabelText(firstField), { target: { value } })
    }

    it('keeps the unchanged exercises and drops the changed one', async () => {
      const { rerender } = render(view(ONE_ROUTE))
      answer('Push-up', 'Set 1', '7')
      answer('Side plank', 'Hold 1 left', '22')

      press('Edit plan')
      expand('Push-up')
      type('Sets', '4')
      await saveAndRefresh(rerender)

      expect(result('Push-up', 'Partly')).not.toBeChecked()
      expect(within(openDetails('Push-up')).getByLabelText('Set 1')).toHaveValue('5')
      expect(result('Side plank', 'Partly')).toBeChecked()
      expect(within(openDetails('Side plank')).getByLabelText('Hold 1 left')).toHaveValue('22')
    })

    it('keeps typed results when only the name and a cue were fixed', async () => {
      const { rerender } = render(view(ONE_ROUTE))
      answer('Push-up', 'Set 1', '7')

      press('Edit plan')
      expand('Push-up')
      type('Name', 'Press-up')
      type('Cues', 'Slow down')
      await saveAndRefresh(rerender)

      expect(result('Press-up', 'Partly')).toBeChecked()
      expect(within(openDetails('Press-up')).getByLabelText('Set 1')).toHaveValue('7')
    })

    it('forgets a check-in error once the editor opens, since it can name an old exercise', () => {
      render(view(ONE_ROUTE))
      press('Save check-in')
      expect(screen.getByText('Choose Done, Partly or Skipped for Push-up.')).toBeInTheDocument()

      press('Edit plan')
      press('Cancel')

      expect(screen.queryByText(/Choose Done/)).not.toBeInTheDocument()
    })

    it('drops a swapped exercise and keeps the rest through a reorder', async () => {
      const { rerender } = render(view(ONE_ROUTE))
      answer('Push-up', 'Set 1', '7')
      answer('Side plank', 'Hold 1 left', '22')

      press('Edit plan')
      expand('Push-up')
      press('Swap for another exercise')
      type('Name', 'Bench press')
      press('Move Side plank up')
      await saveAndRefresh(rerender)

      expect(result('Bench press', 'Partly')).not.toBeChecked()
      expect(result('Side plank', 'Partly')).toBeChecked()
      expect(within(openDetails('Side plank')).getByLabelText('Hold 1 left')).toHaveValue('22')
    })

    it('keeps every draft after Cancel', () => {
      render(view(ONE_ROUTE))
      answer('Push-up', 'Set 1', '7')

      press('Edit plan')
      press('Cancel')

      expect(result('Push-up', 'Partly')).toBeChecked()
      expect(within(openDetails('Push-up')).getByLabelText('Set 1')).toHaveValue('7')
    })

    const COVERING: SavedCheckIn = {
      updatedAt: READ_AT,
      routeId: 'main',
      results: [
        { itemId: 'pushup', status: 'done', actual: { kind: 'sets', reps: [5, 5, 5] } },
        { itemId: 'plank', status: 'skipped' },
        { itemId: 'finisher', status: 'skipped' },
      ],
    }

    it('no longer reads Saved once a dose changed, even with the same fields', async () => {
      const { rerender } = render(view(ONE_ROUTE, COVERING))
      expect(screen.getByText('Saved.')).toBeInTheDocument()

      press('Edit plan')
      expand('Push-up')
      type('Rest (seconds)', '45')
      await saveAndRefresh(rerender, COVERING)

      expect(screen.queryByText('Saved.')).not.toBeInTheDocument()
      expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    })

    it("starts a changed dose from the plan, not from the stored check-in's numbers", async () => {
      const stored: SavedCheckIn = {
        ...COVERING,
        results: [
          { itemId: 'pushup', status: 'done', actual: { kind: 'sets', reps: [4, 4, 4] } },
          ...COVERING.results.slice(1),
        ],
      }
      const { rerender } = render(view(ONE_ROUTE, stored))
      expect(result('Push-up', 'Done')).toBeChecked()

      press('Edit plan')
      expand('Push-up')
      type('Rest (seconds)', '45')
      await saveAndRefresh(rerender, stored)

      expect(result('Push-up', 'Done')).not.toBeChecked()
      expect(within(openDetails('Push-up')).getByLabelText('Set 1')).toHaveValue('5')
      expect(result('Side plank', 'Skipped')).toBeChecked()
    })

    it('no longer reads Saved once an exercise was swapped', async () => {
      const { rerender } = render(view(ONE_ROUTE, COVERING))

      press('Edit plan')
      expand('Push-up')
      press('Swap for another exercise')
      type('Name', 'Bench press')
      await saveAndRefresh(rerender, COVERING)

      expect(screen.queryByText('Saved.')).not.toBeInTheDocument()
      expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    })

    /** ONE_ROUTE as another writer stores it: a push-up dose that spells out what it leaves off. */
    const SPELLED_OUT: SessionPlan = {
      routes: [
        {
          ...ONE_ROUTE.routes[0]!,
          items: ONE_ROUTE.routes[0]!.items.map((item) =>
            item.id === 'pushup' ? { ...item, dose: { ...item.dose, perSide: false } } : item,
          ) as SessionPlan['routes'][0]['items'],
        },
      ],
    }

    it.each([
      ['a plain dose', ONE_ROUTE],
      ['a dose with perSide off', SPELLED_OUT],
    ])('still reads Saved, with its result, after a new name: %s', async (_label, plan) => {
      const { rerender } = render(view(plan, COVERING))

      press('Edit plan')
      expand('Push-up')
      type('Name', 'Press-up')
      await saveAndRefresh(rerender, COVERING)

      expect(result('Press-up', 'Done')).toBeChecked()
      expect(screen.getByText('Saved.')).toBeInTheDocument()
    })

    const SORE: SavedCheckIn = {
      ...COVERING,
      results: [
        {
          itemId: 'pushup',
          status: 'partial',
          actual: { kind: 'sets', reps: [4, 4, 4] },
          note: 'Left knee sore',
        },
        ...COVERING.results.slice(1),
      ],
    }

    async function changeRest(rerender: (ui: React.ReactNode) => void): Promise<void> {
      press('Edit plan')
      expand('Push-up')
      type('Rest (seconds)', '45')
      await saveAndRefresh(rerender, SORE)
    }

    it("sends the plan's numbers and the kept note once a changed exercise is answered", async () => {
      const { rerender } = render(view(ONE_ROUTE, SORE))
      await changeRest(rerender)

      press('Save check-in')
      expect(screen.getByText('Choose Done, Partly or Skipped for Push-up.')).toBeInTheDocument()
      expect(saveCheckInChanges).not.toHaveBeenCalled()

      fireEvent.click(result('Push-up', 'Done'))
      await act(async () => press('Save check-in'))

      expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
      expect(vi.mocked(saveCheckInChanges).mock.calls[0]![0]).toMatchObject({
        results: [
          {
            itemId: 'pushup',
            status: 'done',
            actual: { kind: 'sets', reps: [5, 5, 5] },
            note: 'Left knee sore',
          },
          { itemId: 'plank', status: 'skipped' },
          { itemId: 'finisher', status: 'skipped' },
        ],
      })
      expect(lastSave()).toMatchObject({
        changed: [{ itemId: 'pushup', fields: ['status', 'weight', 'value0', 'value1', 'value2'] }],
      })
      expect(screen.getByText('Saved.')).toBeInTheDocument()
    })

    it('skips a changed exercise with the rest of the session', async () => {
      const { rerender } = render(view(ONE_ROUTE, SORE))
      await changeRest(rerender)

      press('Skip session')

      expect(result('Push-up', 'Skipped')).toBeChecked()
    })

    it('leaves the other route, its result and its Saved, alone', async () => {
      const stored: SavedCheckIn = {
        updatedAt: READ_AT,
        routeId: 'bw',
        results: [{ itemId: 'squat', status: 'done', actual: { kind: 'duration', minutes: 2 } }],
      }
      const { rerender } = render(view(TWO_ROUTES, stored))
      const route = (name: string): boolean => fireEvent.click(screen.getByRole('radio', { name }))
      expect(screen.getByText('Saved.')).toBeInTheDocument()

      route('Weights')
      answer('Goblet squat', 'Set 1', '6')
      fireEvent.click(result('Romanian deadlift', 'Partly'))
      press('Edit plan')
      expand('Goblet squat')
      type('Rest (seconds)', '45')
      await saveAndRefresh(rerender, stored)

      expect(result('Goblet squat', 'Partly')).not.toBeChecked()
      expect(result('Romanian deadlift', 'Partly')).toBeChecked()
      expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
      route('Bodyweight')
      expect(result('Air squat', 'Done')).toBeChecked()
      expect(screen.getByText('Saved.')).toBeInTheDocument()
    })

    it("keeps the other route's typed results", async () => {
      const { rerender } = render(view(TWO_ROUTES))
      const route = (name: string): boolean => fireEvent.click(screen.getByRole('radio', { name }))
      answer('Air squat', 'Minutes', '1')

      route('Weights')
      press('Edit plan')
      expand('Goblet squat')
      type('Rest (seconds)', '45')
      await saveAndRefresh(rerender)

      route('Bodyweight')
      expect(result('Air squat', 'Partly')).toBeChecked()
      expect(within(openDetails('Air squat')).getByLabelText('Minutes')).toHaveValue('1')
    })

    it('stays unsaved when a check-in sent before the plan edit lands after it', async () => {
      let land: (value: Awaited<ReturnType<typeof saveCheckInChanges>>) => void = () => {}
      vi.mocked(saveCheckInChanges).mockReturnValueOnce(
        new Promise((resolve) => {
          land = resolve
        }),
      )
      const { rerender } = render(view(ONE_ROUTE, COVERING))
      fireEvent.click(result('Push-up', 'Partly'))
      press('Save check-in')

      press('Edit plan')
      expand('Push-up')
      type('Rest (seconds)', '45')
      // The plan's answer comes first; the editor closes once both have answered.
      await act(async () => press('Save plan'))
      await act(async () => land(answerWith([{ itemId: 'pushup', status: 'partial' }])))
      rerender(view(sent().plan, COVERING))

      expect(screen.queryByText('Saved.')).not.toBeInTheDocument()
      expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
      // The answer was for the old dose, so the exercise still asks for a new one.
      expect(result('Push-up', 'Partly')).not.toBeChecked()
    })
  })
})
