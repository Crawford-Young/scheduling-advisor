import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { SessionPlanView } from './session-plan-view'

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

describe('SessionPlanView — one route', () => {
  it('shows the duration and item count with no route badge', () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={53} />)
    const stats = screen.getByTestId('session-stats')
    expect(stats).toHaveTextContent('53 min')
    expect(stats).toHaveTextContent('3 items')
    expect(stats).not.toHaveTextContent('Main')
  })

  it('offers no route choice', () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={53} />)
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(screen.queryByText('Chosen when you start.')).not.toBeInTheDocument()
  })

  it('lists items in order with a padded index, name, variant, dose and cues', () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={53} />)
    const list = screen.getByRole('list', { name: 'Plan items' })
    const items = within(list).getAllByRole('listitem', { name: /./ })
    expect(items).toHaveLength(3)

    const first = items[0]!
    expect(first).toHaveTextContent('01')
    expect(within(first).getByRole('heading', { name: 'Push-up' })).toBeInTheDocument()
    expect(first).toHaveTextContent('Incline push-up')
    expect(first).toHaveTextContent('3 sets of 5 to 8, rest 90 s')
    expect(within(first).getByText('Brace your core')).toBeInTheDocument()
    expect(within(first).getByText('Elbows at 45°')).toBeInTheDocument()

    expect(items[1]).toHaveTextContent('02')
    expect(items[1]).toHaveTextContent('2 holds of 30 s each side')
  })

  it("lists a circuit's parts with their own doses and cues", () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={53} />)
    const circuit = screen.getByRole('listitem', { name: 'Finisher' })
    expect(circuit).toHaveTextContent('03')
    expect(circuit).toHaveTextContent('3 rounds, rest 60 s')
    const parts = within(circuit).getByRole('list', { name: 'Finisher parts' })
    expect(parts).toHaveTextContent('Burpee')
    expect(parts).toHaveTextContent('1 set of 10')
    expect(parts).toHaveTextContent('Land softly')
    expect(parts).toHaveTextContent('Jog in place')
    expect(parts).toHaveTextContent('1 min')
  })

  it('shows the medical line under a plan', () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={53} />)
    expect(screen.getByText(MEDICAL_LINE)).toBeInTheDocument()
  })

  it('leaves out the duration when the session has none', () => {
    render(<SessionPlanView plan={ONE_ROUTE} durationMin={null} />)
    expect(screen.getByTestId('session-stats')).not.toHaveTextContent('min')
  })
})

describe('SessionPlanView — two routes', () => {
  it('offers a labelled route radio group, first route chosen, with helper text', () => {
    render(<SessionPlanView plan={TWO_ROUTES} durationMin={40} />)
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
    render(<SessionPlanView plan={TWO_ROUTES} durationMin={40} />)
    const stats = screen.getByTestId('session-stats')
    expect(stats).toHaveTextContent('1 item')
    expect(within(stats).getByText('Bodyweight')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Air squat' })).toBeInTheDocument()
  })

  it('swaps the list, count and badge when another route is chosen', async () => {
    const user = userEvent.setup()
    render(<SessionPlanView plan={TWO_ROUTES} durationMin={40} />)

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
    render(<SessionPlanView plan={TWO_ROUTES} durationMin={40} />)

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
    render(<SessionPlanView plan={PLAN} durationMin={30} />)
    expect(screen.getByRole('listitem', { name: 'Goblet squat' })).toBeInTheDocument()
  })

  it('renders repeated cues once each', () => {
    render(<SessionPlanView plan={PLAN} durationMin={30} />)
    expect(screen.getAllByText('Breathe')).toHaveLength(2)
  })
})

describe('SessionPlanView — refreshed plan', () => {
  it('falls back to the first route when the chosen route no longer exists', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SessionPlanView plan={TWO_ROUTES} durationMin={40} />)
    await user.click(screen.getByRole('radio', { name: 'Weights' }))

    rerender(<SessionPlanView plan={ONE_ROUTE} durationMin={40} />)

    expect(screen.getByRole('heading', { name: 'Push-up' })).toBeInTheDocument()
    expect(screen.getByTestId('session-stats')).toHaveTextContent('3 items')
  })
})

describe('SessionPlanView — no plan', () => {
  it('shows an empty state and no medical line', () => {
    render(<SessionPlanView plan={null} durationMin={30} />)
    expect(screen.getByText('No session plan yet')).toBeInTheDocument()
    expect(screen.getByText(/Cy or you can add one later/)).toBeInTheDocument()
    expect(screen.queryByText(MEDICAL_LINE)).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Plan items' })).not.toBeInTheDocument()
  })

  it('still shows the duration', () => {
    render(<SessionPlanView plan={null} durationMin={30} />)
    expect(screen.getByTestId('session-stats')).toHaveTextContent('30 min')
  })

  it('renders no stats line when there is neither a plan nor a duration', () => {
    render(<SessionPlanView plan={null} durationMin={null} />)
    expect(screen.queryByTestId('session-stats')).not.toBeInTheDocument()
  })
})
