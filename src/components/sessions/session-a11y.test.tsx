import * as React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { SavedCheckIn } from '@/lib/check-in-draft'
import { PUSH_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { SessionBreadcrumb } from './session-breadcrumb'
import { SessionPlanView } from './session-plan-view'
import { SessionWhen } from './session-when'

vi.mock('@/server/actions/session-plan', () => ({ saveSessionPlan: vi.fn() }))
vi.mock('@/server/actions/check-ins', () => ({ saveCheckInChanges: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ startSessionWalk: vi.fn() }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/server/actions/check-in-measures', () => ({ logCheckInMeasures: vi.fn() }))

const READ_AT = '2026-11-30T09:00:00.000Z'
const THEMES = ['dark', 'light'] as const

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'bw',
      name: 'Bodyweight',
      items: [
        {
          id: 'pushup',
          name: 'Push-up',
          variant: 'Incline push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
          cues: ['Brace your core'],
        },
        {
          id: 'circuit',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 2,
            parts: [{ id: 'b', name: 'Burpee', dose: { kind: 'duration', minutes: 1 }, cues: [] }],
          },
          cues: [],
        },
      ],
    },
    {
      id: 'wt',
      name: 'Weights',
      items: [{ id: 'g', name: 'Goblet squat', dose: { kind: 'duration', minutes: 2 }, cues: [] }],
    },
  ],
}

const PLAN_WITH_DIAGRAMS: SessionPlan = {
  routes: [
    {
      id: 'bw',
      name: 'Bodyweight',
      items: [
        {
          id: 'pushup',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
          cues: [],
          diagram: PUSH_UP_DIAGRAM,
        },
        {
          id: 'circuit',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 2,
            parts: [
              {
                id: 's',
                name: 'Squat',
                dose: { kind: 'duration', minutes: 1 },
                diagram: SQUAT_DIAGRAM,
              },
            ],
          },
          cues: [],
        },
      ],
    },
  ],
}

const START = new Date(2026, 10, 30, 17, 15).toISOString()
const END = new Date(2026, 10, 30, 18, 8).toISOString()
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const TITLE = 'Strength'
// Local wall clock (no TZ is pinned), so the day reads Mon 30 Nov in any zone.
const START_AT = new Date(2026, 10, 30, 17, 15).toISOString()

// Mirrors the page body inside AppShell's <main> (a bare fragment trips axe's
// `region` rule on the harness, not on the surface).
function SessionSurface({
  plan,
  checkIn = null,
  canCheckIn = true,
}: {
  readonly plan: SessionPlan | null
  readonly checkIn?: SavedCheckIn | null
  readonly canCheckIn?: boolean
}): React.JSX.Element {
  return (
    <main>
      <SessionBreadcrumb startAt={START} endAt={END} allDay={false} title="Strength" />
      <SessionWhen startAt={START} endAt={END} allDay={false} use24h />
      <h1>Strength</h1>
      <SessionPlanView
        canCheckIn={canCheckIn}
        eventId={EVENT_ID}
        title={TITLE}
        startAt={START_AT}
        checkIn={checkIn}
        plan={plan}
        durationMin={53}
      />
    </main>
  )
}

// The details column joins at lg; happy-dom's innerWidth (1024) would match it,
// so each test pins the width: phone by default, wide where it says so.
const WIDE_QUERY = '(min-width: 64rem)'
const originalMatchMedia = window.matchMedia
let wide = false

beforeEach(() => {
  wide = false
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === WIDE_QUERY && wide,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  window.matchMedia = originalMatchMedia
  document.documentElement.className = ''
  cleanup()
})

/** Opens an item's details and returns the details group. */
function openDetails(name: string): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: `Details, ${name}` }))
  return screen.getByRole('group', { name: `Details, ${name}` })
}

async function expectNoViolationsInBothThemes(): Promise<void> {
  for (const theme of THEMES) {
    document.documentElement.className = theme
    expect(await axe(document.body)).toHaveNoViolations()
  }
}

describe('session surface accessibility', () => {
  it('a two-route plan has no violations in either theme', async () => {
    render(<SessionSurface plan={PLAN} />)
    await expectNoViolationsInBothThemes()
  })

  it('an open timer, with its controls and live region, has no violations in either theme', async () => {
    render(<SessionSurface plan={PLAN} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Push-up' }))
    expect(screen.getByRole('timer')).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('a saved check-in with a skipped item and an inline error has no violations in either theme', async () => {
    render(
      <SessionSurface
        plan={PLAN}
        checkIn={{
          updatedAt: READ_AT,
          routeId: 'bw',
          results: [
            { itemId: 'pushup', status: 'partial', actual: { kind: 'sets', reps: [5, 5, 3] } },
            { itemId: 'circuit', status: 'skipped', note: 'Out of time' },
          ],
        }}
      />,
    )
    expect(screen.getByText('Checked in')).toBeInTheDocument()
    fireEvent.change(within(openDetails('Push-up')).getByLabelText('Set 1'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    // The sticky bar's alert names the problem; the item's result radiogroup points at it.
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
    expect(screen.getByRole('radiogroup', { name: 'Result, Push-up' })).toHaveAttribute(
      'aria-describedby',
      screen.getByRole('alert').id,
    )
    await expectNoViolationsInBothThemes()
  })

  it('a session with no time, which cannot be checked in, has no violations', async () => {
    render(<SessionSurface plan={PLAN} canCheckIn={false} />)
    expect(screen.getByText(/can't be checked in/)).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('an open row on a phone, with its picture, cues and fields inline, has no violations', async () => {
    render(<SessionSurface plan={PLAN} />)
    const details = openDetails('Push-up')
    expect(within(details).getByText('Brace your core')).toBeInTheDocument()
    expect(within(details).getByLabelText('Set 1')).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('the wide details column, and its hint once closed, have no violations', async () => {
    wide = true
    render(<SessionSurface plan={PLAN} />)
    expect(screen.getByRole('group', { name: 'Details, Push-up' })).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
    fireEvent.click(screen.getByRole('button', { name: 'Details, Push-up' }))
    expect(screen.getByText('Open Details on an exercise to see it here.')).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('diagrams on an item, a circuit part and an open timer have no violations', async () => {
    render(<SessionSurface plan={PLAN_WITH_DIAGRAMS} />)
    openDetails('Push-up')
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Push-up' }))
    // The timer's larger copy is decorative while the open details' thumbnail names it.
    expect(screen.getAllByRole('img', { name: PUSH_UP_DIAGRAM.alt })).toHaveLength(1)
    await expectNoViolationsInBothThemes()
    const finisher = openDetails('Finisher')
    expect(within(finisher).getByRole('img', { name: SQUAT_DIAGRAM.alt })).toBeInTheDocument()
    // Push-up's details closed, so its timer's diagram now carries the name itself.
    expect(screen.getAllByRole('img', { name: PUSH_UP_DIAGRAM.alt })).toHaveLength(1)
    await expectNoViolationsInBothThemes()
  })

  it('the plan editor, closed rows and an open row of sets, has no violations', async () => {
    render(<SessionSurface plan={PLAN} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit plan' }))
    expect(screen.getByRole('list', { name: 'Exercises' })).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
    fireEvent.click(screen.getByRole('button', { name: 'Edit, Push-up' }))
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('an open circuit in the plan editor has no violations', async () => {
    render(<SessionSurface plan={PLAN} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit plan' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit, Finisher' }))
    expect(screen.getByRole('group', { name: 'Circuit exercise 1' })).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('a problem in the plan editor has no violations', async () => {
    render(<SessionSurface plan={PLAN} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit plan' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit, Push-up' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save plan' }))
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true')
    await expectNoViolationsInBothThemes()
  })

  it('writing a first plan has no violations', async () => {
    render(<SessionSurface plan={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Write a plan' }))
    expect(screen.getByRole('list', { name: 'Exercises' })).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('the empty state has no violations in either theme', async () => {
    render(<SessionSurface plan={null} />)
    await expectNoViolationsInBothThemes()
  })
})
