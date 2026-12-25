import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ReadOnlyPlan } from './read-only-plan'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { PUSH_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'

// cybond-specs#8 ruling Q4: a shared exercise block shows the full plan with
// diagrams, read-only — items, doses, cues — with no timers and no check-in.

const ONE_ROUTE: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'squat',
          name: 'Goblet squat',
          variant: 'Heels raised',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 90 },
          cues: ['Chest up', 'Knees out'],
          diagram: SQUAT_DIAGRAM,
        },
        {
          id: 'circuit',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 2,
            parts: [
              {
                id: 'pu',
                name: 'Push-up',
                dose: { kind: 'duration', minutes: 0.5 },
                cues: ['Elbows in'],
                diagram: PUSH_UP_DIAGRAM,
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
      items: [
        {
          id: 'a',
          name: 'Plank',
          dose: { kind: 'hold', holds: 2, holdSec: 30, restSec: 30 },
          cues: [],
        },
      ],
    },
    {
      id: 'wt',
      name: 'Weights',
      items: [
        {
          id: 'b',
          name: 'Deadlift',
          dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 5, restSec: 120 },
          cues: [],
        },
      ],
    },
  ],
}

describe('ReadOnlyPlan', () => {
  it('ends with the medical line, unless its parent shows it', () => {
    const { rerender } = render(<ReadOnlyPlan plan={ONE_ROUTE} />)
    expect(screen.getByText('This plan is not medical advice.')).toBeInTheDocument()
    rerender(<ReadOnlyPlan plan={ONE_ROUTE} medicalLine={false} />)
    expect(screen.queryByText('This plan is not medical advice.')).not.toBeInTheDocument()
  })

  it('shows each item with its name, variant, dose, cues and diagram', () => {
    render(<ReadOnlyPlan plan={ONE_ROUTE} />)
    const list = screen.getByRole('list', { name: 'Plan items' })
    const squat = within(list).getByRole('listitem', { name: 'Goblet squat' })
    expect(squat).toHaveTextContent('Heels raised')
    expect(squat).toHaveTextContent('3 sets of 8 to 10, rest 90 s')
    expect(within(squat).getByText('Chest up')).toBeInTheDocument()
    expect(within(squat).getByText('Knees out')).toBeInTheDocument()
    expect(within(squat).getByRole('img', { name: SQUAT_DIAGRAM.alt! })).toBeInTheDocument()
  })

  it('shows a circuit’s parts with their own doses, cues and diagrams', () => {
    render(<ReadOnlyPlan plan={ONE_ROUTE} />)
    const parts = screen.getByRole('list', { name: 'Finisher parts' })
    expect(parts).toHaveTextContent('Push-up')
    expect(parts).toHaveTextContent('Elbows in')
    expect(within(parts).getByRole('img', { name: PUSH_UP_DIAGRAM.alt! })).toBeInTheDocument()
  })

  it('has no timers, no route chooser and no check-in', () => {
    render(<ReadOnlyPlan plan={TWO_ROUTES} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(screen.queryByText(/check in/i)).not.toBeInTheDocument()
  })

  it('lists every route of a plan with a choice, each named', () => {
    render(<ReadOnlyPlan plan={TWO_ROUTES} />)
    expect(
      within(screen.getByRole('list', { name: 'Bodyweight' })).getByRole('listitem', {
        name: 'Plank',
      }),
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('list', { name: 'Weights' })).getByRole('listitem', {
        name: 'Deadlift',
      }),
    ).toBeInTheDocument()
  })

  it('wraps within a narrow container: no row or picture can widen it', () => {
    const { container } = render(<ReadOnlyPlan plan={ONE_ROUTE} />)
    expect(container.firstElementChild).toHaveClass('min-w-0', 'max-w-full')
    const squat = screen.getByRole('listitem', { name: 'Goblet squat' })
    expect(squat).toHaveClass('min-w-0')
    expect(within(squat).getByText('3 sets of 8 to 10, rest 90 s')).toHaveClass('break-words')
    expect(within(squat).getByText('Chest up')).toHaveClass('break-words')
    expect(within(squat).getByRole('heading', { name: 'Goblet squat' })).toHaveClass('break-words')
    for (const picture of screen.getAllByRole('img')) {
      expect(picture).toHaveClass('max-w-full')
    }
    const parts = screen.getByRole('list', { name: 'Finisher parts' })
    expect(within(parts).getByText('30 s')).toHaveClass('break-words')
  })

  it('keeps item heading ids unique across routes and instances', () => {
    const { container } = render(
      <>
        <ReadOnlyPlan plan={TWO_ROUTES} />
        <ReadOnlyPlan plan={TWO_ROUTES} />
      </>,
    )
    const ids = [...container.querySelectorAll('h3')].map((h) => h.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
