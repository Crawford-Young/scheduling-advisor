import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ProposeCheckInResult,
  ProposeEventResult,
  ProposeHabitResult,
  ProposePlanChangeResult,
} from './tool-result-renderer'
import { MeasureProposalCard } from './measure-proposal-card'
import { ActionConfirmCard } from './action-confirm-card'
import { ProposalCardShell } from './proposal-card-shell'
import { updateCardSaveState } from '@/lib/chat/card-saves-state'
import { CheckInProposalCard } from './check-in-proposal-card'
import type { CheckInProposal } from '@/lib/chat/check-in-proposal'
import type { PlanChangeProposal } from '@/lib/chat/plan-change'
import type { HabitProposal } from '@/lib/chat/habit-proposal'
import { forgetOpenCards } from '@/lib/chat/open-cards'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import { logMeasureEntry } from '@/server/actions/measures'
import { saveWalkCheckIn, saveWalkPlanChange } from '@/server/actions/session-walk'
import { NOTHING_SAVED } from '@/lib/refusals'

vi.mock('@/server/actions/day-events', () => ({
  getDayEvents: vi.fn(async () => ({ data: [] })),
  getWeekEventsForProposal: vi.fn(async () => ({ data: [] })),
}))
vi.mock('@/components/chat/use-day-events', () => ({
  useDayEvents: () => ({
    range: { start: new Date(2027, 1, 14), end: new Date(2027, 1, 15) },
    lookup: { status: 'ready', events: [] },
  }),
  useWeekEvents: () => ({ status: 'ready', events: [] }),
}))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({
  saveWalkCheckIn: vi.fn(),
  saveWalkPlanChange: vi.fn(),
}))

const CHECK_IN: CheckInProposal = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2027-02-14T09:00:00.000Z',
  planVersion: 'v1',
  routeId: 'main',
  results: [{ itemId: 'jog', status: 'skipped' }],
  lines: [{ name: 'Jog', planned: '20 min' }],
}
const PLAN_CHANGE: PlanChangeProposal = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  afterVersion: 'v2',
  change: { changes: [{ item: 'i1', action: 'drop' }] },
  newIds: [],
  lines: [{ action: 'drop', name: 'Jog', before: 'Jog: 20 min' }],
}
const HABIT: HabitProposal = {
  title: 'Run',
  date: '2027-02-15',
  weeks: 4,
  weeklyTarget: 1,
  sessions: [{ day: 'Mon', date: '2027-02-15', start: '07:00', end: '07:30', minutes: 30 }],
}
const INVALID = { error: { formErrors: [], fieldErrors: { title: ['Too long'] } } }

const button = (name: RegExp): HTMLElement => screen.getByRole('button', { name })
const gone = (name: RegExp): void => expect(screen.queryByRole('button', { name })).toBeNull()

async function press(name: RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(button(name))
  })
}

interface Held<T> {
  readonly promise: Promise<T>
  readonly answer: (value: T) => Promise<void>
}
function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return {
    promise,
    answer: async (value) => {
      await act(async () => resolve(value))
    },
  }
}

const event = (): React.JSX.Element => (
  <ProposeEventResult
    toolCallId="event-call"
    createId="33333333-3333-4333-8333-333333333333"
    result={{ title: 'Dentist', date: '2027-02-14', start: '10:00', end: '11:00' }}
  />
)
const habit = (): React.JSX.Element => (
  <ProposeHabitResult
    toolCallId="habit-call"
    seriesId="44444444-4444-4444-8444-444444444444"
    proposal={HABIT}
  />
)
const checkIn = (): React.JSX.Element => (
  <ProposeCheckInResult toolCallId="check-in-call" proposal={CHECK_IN} />
)
const planChange = (): React.JSX.Element => (
  <ProposePlanChangeResult toolCallId="plan-call" proposal={PLAN_CHANGE} />
)

beforeEach(() => {
  forgetOpenCards()
  vi.mocked(createEvent).mockReset()
  vi.mocked(createSeries).mockReset()
  vi.mocked(logMeasureEntry).mockReset()
  vi.mocked(saveWalkCheckIn).mockReset()
  vi.mocked(saveWalkPlanChange).mockReset()
})

describe.each([
  ['event', event, createEvent],
  ['habit', habit, createSeries],
] as const)('a %s card', (_, card, action) => {
  it('says a save refused for good cannot be added and offers no Retry', async () => {
    vi.mocked(action).mockResolvedValue(INVALID as never)
    const first = render(card())
    await press(/^Confirm/)
    expect(screen.getByRole('alert')).toHaveTextContent(/trying again won't help/i)
    gone(/^Retry/)
    gone(/^Confirm/)
    first.unmount()
    render(card())
    expect(screen.getByRole('alert')).toHaveTextContent(/trying again won't help/i)
    gone(/^Retry/)
  })

  it('shows as saving when drawn again, then the failure', async () => {
    const save = held<{ error: string }>()
    vi.mocked(action).mockReturnValue(save.promise as never)
    const first = render(card())
    await press(/^Confirm/)
    first.unmount()
    render(card())
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    gone(/^Confirm/)
    gone(/^Deny/)
    await save.answer({ error: 'boom' })
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i)
    expect(button(/^Confirm/)).toBeEnabled()
  })
})

describe('a failure the person has read', () => {
  it('is gone from the card drawn again, and one that landed unread is not', async () => {
    vi.mocked(createEvent).mockResolvedValue({ error: 'boom' } as never)
    const first = render(event())
    await press(/^Confirm/)
    first.unmount()
    render(event())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(button(/^Confirm/)).toBeEnabled()
  })

  it('stays on a card left before the save failed', async () => {
    const save = held<{ error: string }>()
    vi.mocked(createEvent).mockReturnValue(save.promise as never)
    const first = render(event())
    await press(/^Confirm/)
    first.unmount()
    await save.answer({ error: 'boom' })
    render(event())
    expect(screen.getByRole('alert')).toHaveTextContent(/try again/i)
  })
})

describe('an event card drawn again during a save that succeeds', () => {
  it('shows Added', async () => {
    const save = held<{ data: { id: string } }>()
    vi.mocked(createEvent).mockReturnValue(save.promise as never)
    const first = render(event())
    await press(/^Confirm/)
    first.unmount()
    render(event())
    await save.answer({ data: { id: 'made' } })
    expect(screen.getByText('Added')).toBeInTheDocument()
    gone(/^Confirm/)
  })
})

describe.each([
  ['check-in', checkIn, saveWalkCheckIn],
  ['plan change', planChange, saveWalkPlanChange],
] as const)('a %s card', (_, card, action) => {
  it('keeps a refusal for good when drawn again', async () => {
    vi.mocked(action).mockResolvedValue({ error: 'It moved.', refused: 'changed' })
    const first = render(card())
    await press(/^Confirm/)
    first.unmount()
    render(card())
    expect(screen.getByRole('alert')).toHaveTextContent('It moved.')
    expect(screen.getByRole('link', { name: 'Open the session' })).toBeInTheDocument()
    gone(/^Confirm/)
    gone(/^Retry/)
  })

  it('shows as saving when drawn again, then the failure', async () => {
    const save = held<{ error: string }>()
    vi.mocked(action).mockReturnValue(save.promise as never)
    const first = render(card())
    await press(/^Confirm/)
    first.unmount()
    render(card())
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    gone(/^Confirm/)
    await save.answer({ error: 'No luck.' })
    expect(screen.getByRole('alert')).toHaveTextContent('No luck.')
    expect(button(/^Confirm/)).toBeEnabled()
  })
})

it('offers no Confirm for a check-in once its session is checked in', () => {
  render(<CheckInProposalCard proposal={CHECK_IN} checkedIn />)
  gone(/^Confirm/)
  expect(button(/^Deny/)).toBeEnabled()
})

describe('a measure card', () => {
  const proposal = {
    measureId: '22222222-2222-4222-8222-222222222222',
    measureName: 'Weight',
    value: 79,
    unit: 'kg' as const,
    date: '2027-02-14',
    amount: '79 kg',
  }

  it.each([
    ['a measure that is gone', 'Measure not found', /measure not found/i],
    ['invalid values', INVALID.error, /can't be logged/i],
  ])('offers no Retry after %s', async (_, error, said) => {
    vi.mocked(logMeasureEntry).mockResolvedValue({ error } as never)
    render(<MeasureProposalCard proposal={proposal} />)
    await press(/^Confirm/)
    expect(screen.getByRole('alert')).toHaveTextContent(said)
    expect(screen.getByRole('alert')).toHaveTextContent(/trying again won't help/i)
    gone(/^Retry/)
  })

  it.each([NOTHING_SAVED, 'Too many requests', 'Unauthorized'])(
    'still offers Retry after "%s"',
    async (error) => {
      vi.mocked(logMeasureEntry).mockResolvedValue({ error })
      render(<MeasureProposalCard proposal={proposal} />)
      await press(/^Confirm/)
      expect(screen.getByRole('alert')).toHaveTextContent(error)
      expect(screen.getByRole('alert')).not.toHaveTextContent(/won't help/i)
      expect(button(/^Retry/)).toBeEnabled()
    },
  )
})

// The host that drew the card again keeps a ghost until it hears the answer.
describe('a card drawn again tells its own host once the save lands (#1167)', () => {
  it('an event card, with the made event, and its preview confirmed', async () => {
    const save = held<{ data: { id: string } }>()
    vi.mocked(createEvent).mockReturnValue(save.promise as never)
    const first = render(event())
    await press(/^Confirm/)
    first.unmount()
    const resolved = vi.fn()
    render(
      <ProposeEventResult
        toolCallId="event-call"
        createId="33333333-3333-4333-8333-333333333333"
        result={{ title: 'Dentist', date: '2027-02-14', start: '10:00', end: '11:00' }}
        onEventResolved={resolved}
        inlineDayPreview
      />,
    )
    expect(resolved).not.toHaveBeenCalled()
    await save.answer({ data: { id: 'made' } })
    expect(resolved).toHaveBeenCalledExactlyOnceWith(
      'event-call',
      'confirmed',
      expect.objectContaining({ id: 'made', title: 'Dentist' }),
    )
    expect(
      screen.getAllByTestId('day-block').map((block) => block.getAttribute('data-variant')),
    ).toContain('confirmed')
  })

  it('a habit card', async () => {
    const save = held<{ data: { id: string } }>()
    vi.mocked(createSeries).mockReturnValue(save.promise as never)
    const first = render(habit())
    await press(/^Confirm/)
    first.unmount()
    const resolved = vi.fn()
    render(
      <ProposeHabitResult
        toolCallId="habit-call"
        seriesId="44444444-4444-4444-8444-444444444444"
        proposal={HABIT}
        onEventResolved={resolved}
      />,
    )
    await save.answer({ data: { id: 'made' } })
    expect(resolved).toHaveBeenCalledExactlyOnceWith('habit-call', 'confirmed')
  })
})

describe.each([
  ['event', event, createEvent],
  ['habit', habit, createSeries],
  ['check-in', checkIn, saveWalkCheckIn],
] as const)('pressing again on a failed %s card (#1167)', (_, card, action) => {
  it('shows an ordinary save from a card drawn again', async () => {
    const save = held<{ error: string }>()
    vi.mocked(action).mockReturnValueOnce(save.promise as never)
    vi.mocked(action).mockReturnValue(held().promise as never)
    const first = render(card())
    await press(/^Confirm/)
    first.unmount()
    await save.answer({ error: 'boom' })
    render(card())
    await press(/^Confirm/)
    expect(screen.queryByRole('alert')).toBeNull()
    gone(/^Retry/)
    expect(button(/^Confirm/)).toBeDisabled()
  })
})

describe('a card saving elsewhere over a fixed event (#1167)', () => {
  it('shows no warning and no Add anyway', () => {
    updateCardSaveState('key', { saving: true })
    render(
      <ProposalCardShell
        title="Dentist"
        summary="Dentist"
        heading="Dentist"
        cardKey="key"
        checking={false}
        checkingText="Checking"
        overlapWarning="Overlaps Work"
        failureText="No"
        write={async () => ({ data: null })}
        onConfirmed={() => {}}
        onDenied={() => {}}
      />,
    )
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    expect(screen.queryByText('Overlaps Work')).toBeNull()
    gone(/Add anyway/)
  })
})

const measure = (): React.JSX.Element => (
  <MeasureProposalCard
    proposal={{
      measureId: '22222222-2222-4222-8222-222222222222',
      measureName: 'Weight',
      value: 79,
      unit: 'kg',
      date: '2027-02-14',
      amount: '79 kg',
    }}
  />
)
const action = (): React.JSX.Element => (
  <ActionConfirmCard
    action="Delete Dentist"
    entityType="event"
    onConfirm={async () => 'done'}
    onDeny={vi.fn()}
  />
)

describe.each([
  ['event', event],
  ['habit', habit],
  ['check-in', checkIn],
  ['plan change', planChange],
  ['measure', measure],
  ['action', action],
])('denying a %s card', (_, card) => {
  const question = (): HTMLElement => screen.getByRole('textbox', { name: 'Why not? (optional)' })

  it('takes focus to the question when Deny is pressed from the keyboard', async () => {
    const user = userEvent.setup()
    render(card())
    button(/^Deny/).focus()
    await user.keyboard('{Enter}')
    expect(question()).toHaveFocus()
  })

  it('leaves focus on Deny after a tap or a mouse press, so no phone keyboard opens', async () => {
    const user = userEvent.setup()
    render(card())
    await user.click(button(/^Deny/))
    expect(question()).not.toHaveFocus()
    expect(button(/^Deny/)).toHaveFocus()
  })

  it('gives focus back to Deny after Cancel', async () => {
    const user = userEvent.setup()
    render(card())
    button(/^Deny/).focus()
    await user.keyboard('{Enter}')
    button(/^Cancel$/).focus()
    await user.keyboard('{Enter}')
    expect(button(/^Deny/)).toHaveFocus()
  })

  it.each([
    ['Enter in the box', (): HTMLElement => question()],
    ['Send', (): HTMLElement => button(/^Send$/)],
  ])('moves focus to "Declined" after %s', async (_, from) => {
    const user = userEvent.setup()
    render(card())
    button(/^Deny/).focus()
    await user.keyboard('{Enter}')
    from().focus()
    await user.keyboard('{Enter}')
    const target = screen.getByText('Declined').closest('[tabindex="-1"]')
    expect(target).toHaveFocus()
    // The wrapper, not the badge: a focused badge draws a ring.
    expect(target).toHaveClass('outline-none')
  })

  it('leaves focus alone on a Send pressed with focus outside the card', () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        {card()}
      </>,
    )
    fireEvent.click(button(/^Deny/))
    button(/^Elsewhere$/).focus()
    fireEvent.click(button(/^Send$/))
    expect(button(/^Elsewhere$/)).toHaveFocus()
  })

  it('leaves focus alone on a Cancel pressed with focus outside the card', () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        {card()}
      </>,
    )
    fireEvent.click(button(/^Deny/))
    button(/^Elsewhere$/).focus()
    fireEvent.click(button(/^Cancel$/))
    expect(button(/^Elsewhere$/)).toHaveFocus()
  })
})
