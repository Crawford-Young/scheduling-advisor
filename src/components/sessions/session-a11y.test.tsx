import * as React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { SessionBreadcrumb } from './session-breadcrumb'
import { SessionPlanView } from './session-plan-view'
import { SessionWhen } from './session-when'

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

const START = new Date(2026, 10, 30, 17, 15).toISOString()
const END = new Date(2026, 10, 30, 18, 8).toISOString()

// Mirrors the page body inside AppShell's <main> (a bare fragment trips axe's
// `region` rule on the harness, not on the surface).
function SessionSurface({ plan }: { readonly plan: SessionPlan | null }): React.JSX.Element {
  return (
    <main>
      <SessionBreadcrumb startAt={START} title="Strength" />
      <SessionWhen startAt={START} endAt={END} allDay={false} use24h />
      <h1>Strength</h1>
      <SessionPlanView plan={plan} durationMin={53} />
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

  it('the empty state has no violations in either theme', async () => {
    render(<SessionSurface plan={null} />)
    await expectNoViolationsInBothThemes()
  })
})
