import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { SavedCheckIn } from '@/lib/check-in-draft'
import { PUSH_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { SessionBreadcrumb } from './session-breadcrumb'
import { SessionPlanView } from './session-plan-view'
import { SessionWhen } from './session-when'

vi.mock('@/server/actions/check-ins', () => ({ saveCheckIn: vi.fn() }))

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
      <SessionBreadcrumb startAt={START} title="Strength" />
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

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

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
          routeId: 'bw',
          results: [
            { itemId: 'pushup', status: 'partial', actual: { kind: 'sets', reps: [5, 5, 3] } },
            { itemId: 'circuit', status: 'skipped', note: 'Out of time' },
          ],
        }}
      />,
    )
    expect(screen.getByText('Checked in')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Set 1'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('a session with no time, which cannot be checked in, has no violations', async () => {
    render(<SessionSurface plan={PLAN} canCheckIn={false} />)
    expect(screen.getByText(/can't be checked in/)).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('diagrams on an item, a circuit part and an open timer have no violations', async () => {
    render(<SessionSurface plan={PLAN_WITH_DIAGRAMS} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start timer, Push-up' }))
    // The timer's larger copy is decorative: the thumbnail in the same card names it once.
    expect(screen.getAllByRole('img', { name: PUSH_UP_DIAGRAM.alt })).toHaveLength(1)
    expect(screen.getByRole('img', { name: SQUAT_DIAGRAM.alt })).toBeInTheDocument()
    await expectNoViolationsInBothThemes()
  })

  it('the empty state has no violations in either theme', async () => {
    render(<SessionSurface plan={null} />)
    await expectNoViolationsInBothThemes()
  })
})
