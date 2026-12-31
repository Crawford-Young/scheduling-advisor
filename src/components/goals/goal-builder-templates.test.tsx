import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExistingMeasure } from '@/lib/goals/builder'
import type { UnitPrefs } from '@/lib/units'
import { GoalBuilder } from './goal-builder'

const pushMock = vi.hoisted(() => vi.fn())
const createGoalMock = vi.hoisted(() => vi.fn())
const setDoneEventMock = vi.hoisted(() => vi.fn())
const createEventMock = vi.hoisted(() => vi.fn())
const createSeriesMock = vi.hoisted(() => vi.fn())
const linkSeriesMock = vi.hoisted(() => vi.fn())
import { UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/client-error', () => ({ reportBoundaryError: vi.fn(), sendClientError: vi.fn() }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock }),
}))
vi.mock('@/server/actions/goals', () => ({
  createGoal: (input: unknown) => createGoalMock(input),
  setGoalDoneEvent: (input: unknown) => setDoneEventMock(input),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: (input: unknown) => createEventMock(input),
}))
vi.mock('@/server/actions/series', () => ({
  createSeries: (input: unknown) => createSeriesMock(input),
}))
vi.mock('@/server/actions/goal-links', () => ({
  linkSeries: (input: unknown) => linkSeriesMock(input),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
}))

const METRIC: UnitPrefs = { massUnit: 'kg', distanceUnit: 'km' }
const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const EVENT_ID = '22222222-2222-4222-8222-222222222222'
const RUN_SERIES_ID = '44444444-4444-4444-8444-444444444444'
const LONG_RUN_SERIES_ID = '55555555-5555-4555-8555-555555555555'
const OWN_RUNS: ExistingMeasure = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'run distance',
  dimension: 'distance',
  freeUnit: null,
}
const STORED_MEASURE_ID = '66666666-6666-4666-8666-666666666666'
const TODAY = '2027-02-17'
const RACE_DAY = '2027-10-10'
// Three and ten weeks before the race: the templates' relative due dates.
const LONG_RUN_DUE = '2027-09-19'
const CHECKPOINT_DUE = '2027-08-01'
const MENU = [
  'Lose weight',
  'Keep weight in a range',
  'Run every week',
  'Marathon',
  'Half marathon',
  '10k',
  'Sleep enough',
  'Read every week',
]

beforeEach(() => {
  pushMock.mockReset()
  createGoalMock.mockReset()
  setDoneEventMock.mockReset()
  createEventMock.mockReset()
  createSeriesMock.mockReset()
  linkSeriesMock.mockReset()
  toastErrorMock.mockReset()
  // The server answers with the id each sent measure was stored under.
  createGoalMock.mockImplementation(async (input: { measures: { id: string }[] }) => ({
    data: {
      id: GOAL_ID,
      measureIds: Object.fromEntries(input.measures.map((m) => [m.id, STORED_MEASURE_ID])),
    },
  }))
  createEventMock.mockResolvedValue({ data: { id: EVENT_ID } })
  setDoneEventMock.mockResolvedValue({ data: { goalId: GOAL_ID, eventId: EVENT_ID } })
  createSeriesMock.mockImplementation(async (input: { title: string }) => ({
    data: { id: input.title === 'Run' ? RUN_SERIES_ID : LONG_RUN_SERIES_ID },
  }))
  linkSeriesMock.mockResolvedValue({ data: {} })
})

function setup(measures: readonly ExistingMeasure[] = [], gear?: readonly string[]): UserEvent {
  render(
    <GoalBuilder
      measures={measures}
      prefs={METRIC}
      today={TODAY}
      {...(gear === undefined ? {} : { gear })}
    />,
  )
  return userEvent.setup()
}

function target(n: number): ReturnType<typeof within> {
  return within(screen.getByRole('group', { name: `Target ${n}` }))
}

function startFrom(): ReturnType<typeof within> {
  return within(screen.getByRole('group', { name: 'Start from' }))
}

async function pick(user: UserEvent, template: string): Promise<void> {
  await user.click(startFrom().getByRole('button', { name: template }))
}

async function setDate(user: UserEvent, date: string): Promise<void> {
  const input = screen.getByLabelText('Target date')
  await user.clear(input)
  await user.type(input, date)
}

async function save(user: UserEvent): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Create goal' }))
}

describe('GoalBuilder: starting from templates', () => {
  it('offers the eight templates by unit-free names, with Start blank chosen first', () => {
    setup()
    const names = startFrom()
      .getAllByRole('button')
      .map((b: HTMLElement) => b.textContent)
    expect(names).toEqual(['Start blank', ...MENU])
    expect(startFrom().getByRole('button', { name: 'Start blank' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByLabelText('Goal kind')).toHaveValue('ongoing')
    expect(screen.queryByLabelText('Target date')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Also add' })).not.toBeInTheDocument()
  })

  it('tints the picked pill, leaving the solid fill to the submit button', async () => {
    const user = setup()
    const blank = startFrom().getByRole('button', { name: 'Start blank' })
    const marathon = startFrom().getByRole('button', { name: 'Marathon' })
    expect(blank).toHaveClass('bg-accent-subtle', 'border-accent-text')
    expect(marathon).not.toHaveClass('bg-accent-subtle')
    expect(marathon).not.toHaveClass('hover:bg-accent')
    await pick(user, 'Marathon')
    expect(marathon).toHaveClass('bg-accent-subtle', 'border-accent-text')
    expect(blank).not.toHaveClass('bg-accent-subtle')
  })

  it('fills the form from Marathon and asks for the target date before saving', async () => {
    const user = setup()
    await pick(user, 'Marathon')
    expect(startFrom().getByRole('button', { name: 'Marathon' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(startFrom().getByRole('button', { name: 'Start blank' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(screen.getByLabelText('Title')).toHaveValue('Marathon')
    expect(screen.getByLabelText('Goal kind')).toHaveValue('milestone')
    // A race always has a date: the goal cannot be turned into an ongoing one.
    expect(screen.getByRole('option', { name: 'Ongoing' })).toBeDisabled()
    expect(
      within(screen.getByRole('list', { name: 'Still needed' })).getAllByRole('listitem'),
    ).toHaveLength(1)
    expect(screen.getByRole('list', { name: 'Still needed' })).toHaveTextContent('Target date')
    expect(target(1).getByLabelText('Measure')).toHaveValue('template:run_distance')
    expect(target(1).getByLabelText('Target name (optional)')).toHaveValue(
      'Weekly running distance',
    )
    expect(target(1).getByLabelText('Value (km)')).toHaveValue('30')
    expect(target(3).getByLabelText('Goal type')).toHaveValue('checkpoint')
    expect(target(3).getByLabelText('Value (km)')).toHaveValue('10')

    await save(user)
    expect(screen.getByLabelText('Target date')).toHaveAccessibleDescription('Choose a target date')
    expect(target(3).getByLabelText('Due')).toHaveAccessibleDescription('Enter a due date')
    expect(createGoalMock).not.toHaveBeenCalled()
  })

  it('saves a Marathon goal, then adds its event and its habits and links them', async () => {
    const user = setup()
    await pick(user, 'Marathon')
    await setDate(user, RACE_DAY)
    expect(screen.queryByRole('list', { name: 'Still needed' })).not.toBeInTheDocument()
    expect(target(2).getByLabelText('Due (optional)')).toHaveValue(LONG_RUN_DUE)
    expect(target(3).getByLabelText('Due')).toHaveValue(CHECKPOINT_DUE)
    const also = within(screen.getByRole('group', { name: 'Also add' }))
    expect(
      also.getByRole('checkbox', { name: 'Add the event “Marathon” on the target date' }),
    ).toBeChecked()
    expect(also.getByRole('checkbox', { name: 'Add the habit “Run”' })).toBeChecked()
    expect(also.getByRole('checkbox', { name: 'Add the habit “Long run”' })).toBeChecked()
    // No gear passed: no habit that needs any.
    expect(
      also.queryByRole('checkbox', { name: 'Add the habit “Treadmill run”' }),
    ).not.toBeInTheDocument()
    await save(user)

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
    expect(createGoalMock).toHaveBeenCalledOnce()
    const input = createGoalMock.mock.lastCall?.[0]
    expect(input).toMatchObject({
      title: 'Marathon',
      kind: 'milestone',
      targetDate: RACE_DAY,
      templateKeys: ['marathon'],
      measures: [{ name: 'Run distance', dimension: 'distance', key: 'run_distance' }],
      targets: [
        { kind: 'above', window: 'week', aggregation: 'sum', value: 30 },
        { kind: 'reach', comparator: 'gte', value: 32, dueOn: LONG_RUN_DUE },
        { kind: 'checkpoint', comparator: 'gte', value: 10, dueOn: CHECKPOINT_DUE },
      ],
    })
    const measureId = input.measures[0].id
    expect(input.targets.map((t: { measureId: string }) => t.measureId)).toEqual([
      measureId,
      measureId,
      measureId,
    ])

    expect(createEventMock).toHaveBeenCalledExactlyOnceWith({
      title: 'Marathon',
      startAt: new Date(2027, 9, 10, 0, 0).toISOString(),
      endAt: new Date(2027, 9, 10, 23, 59).toISOString(),
      allDay: true,
      visibility: 'private',
    })
    expect(setDoneEventMock).toHaveBeenCalledExactlyOnceWith({
      goalId: GOAL_ID,
      eventId: EVENT_ID,
    })
    expect(createSeriesMock).toHaveBeenCalledTimes(2)
    expect(createSeriesMock.mock.calls[0]?.[0]).toMatchObject({
      title: 'Run',
      freq: 'weekly',
      tracked: true,
      weeklyTarget: 3,
    })
    expect(createSeriesMock.mock.calls[0]?.[0].timeZone).toBe(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    )
    expect(createSeriesMock.mock.calls[1]?.[0]).toMatchObject({ title: 'Long run' })
    expect(linkSeriesMock.mock.calls.map((c) => c[0])).toEqual([
      { goalId: GOAL_ID, seriesId: RUN_SERIES_ID, promptMeasureId: STORED_MEASURE_ID },
      { goalId: GOAL_ID, seriesId: LONG_RUN_SERIES_ID, promptMeasureId: STORED_MEASURE_ID },
    ])
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('adds nothing the person unticked', async () => {
    const user = setup()
    await pick(user, 'Marathon')
    await setDate(user, RACE_DAY)
    await user.click(
      screen.getByRole('checkbox', { name: 'Add the event “Marathon” on the target date' }),
    )
    await user.click(screen.getByRole('checkbox', { name: 'Add the habit “Long run”' }))
    await user.click(screen.getByRole('checkbox', { name: 'Add the habit “Run”' }))
    await user.click(screen.getByRole('checkbox', { name: 'Add the habit “Run”' }))
    await save(user)

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
    expect(createEventMock).not.toHaveBeenCalled()
    expect(setDoneEventMock).not.toHaveBeenCalled()
    expect(createSeriesMock).toHaveBeenCalledOnce()
    expect(createSeriesMock.mock.lastCall?.[0]).toMatchObject({ title: 'Run' })
  })

  it('asks a habit for the measure the server reused, not a guess by name', async () => {
    createGoalMock.mockImplementation(async (input: { measures: { id: string }[] }) => ({
      data: { id: GOAL_ID, measureIds: { [input.measures[0]!.id]: OWN_RUNS.id } },
    }))
    const user = setup([{ ...OWN_RUNS, name: 'Running' }])
    await pick(user, 'Run every week')
    await save(user)
    await waitFor(() => expect(linkSeriesMock).toHaveBeenCalledOnce())
    expect(linkSeriesMock.mock.lastCall?.[0]).toEqual({
      goalId: GOAL_ID,
      seriesId: RUN_SERIES_ID,
      promptMeasureId: OWN_RUNS.id,
    })
    // An ongoing goal has no event to add.
    expect(screen.queryByRole('checkbox', { name: /^Add the event/ })).not.toBeInTheDocument()
    expect(createEventMock).not.toHaveBeenCalled()
  })

  it('links a habit without a measure when its template measure was swapped out', async () => {
    const user = setup([{ ...OWN_RUNS, name: 'Morning distance' }])
    await pick(user, 'Run every week')
    await user.selectOptions(target(1).getByLabelText('Measure'), OWN_RUNS.id)
    await save(user)
    await waitFor(() => expect(linkSeriesMock).toHaveBeenCalledOnce())
    expect(linkSeriesMock.mock.lastCall?.[0]).toEqual({
      goalId: GOAL_ID,
      seriesId: RUN_SERIES_ID,
    })
  })

  it('combines templates into one ongoing goal and waits for the typed starting weight', async () => {
    const user = setup()
    await pick(user, 'Lose weight')
    await pick(user, 'Read every week')
    expect(screen.getByLabelText('Title')).toHaveValue('Lose weight')
    expect(screen.getByLabelText('Goal kind')).toHaveValue('ongoing')
    expect(screen.getByRole('list', { name: 'Still needed' })).toHaveTextContent(
      'Starting value for Weight lost',
    )
    // Nothing is invented: the starting weight is empty until the person types it.
    expect(target(1).getByLabelText('Starting value (kg)')).toHaveValue('')
    expect(target(2).getByLabelText('Value (pages)')).toHaveValue('100')
    await save(user)
    expect(target(1).getByLabelText('Starting value (kg)')).toHaveAccessibleDescription(
      'Enter a number',
    )
    expect(createGoalMock).not.toHaveBeenCalled()

    await user.type(target(1).getByLabelText('Starting value (kg)'), '80')
    expect(screen.queryByRole('list', { name: 'Still needed' })).not.toBeInTheDocument()
    await save(user)
    await waitFor(() => expect(createGoalMock).toHaveBeenCalledOnce())
    const input = createGoalMock.mock.lastCall?.[0]
    expect(input).toMatchObject({
      kind: 'ongoing',
      templateKeys: ['lose_weight', 'weekly_reading'],
      measures: [{ key: 'body_weight' }, { key: 'pages_read', freeUnit: 'pages' }],
      targets: [{ kind: 'change', value: -5, baseline: 80 }, { kind: 'above' }],
    })
    expect(input).not.toHaveProperty('targetDate')
  })

  it('says which template targets were left out, and why', async () => {
    const user = setup()
    await pick(user, 'Marathon')
    await setDate(user, '2027-04-01')
    const note = screen.getByRole('list', { name: 'Left out' })
    expect(within(note).getAllByRole('listitem')).toHaveLength(1)
    expect(note).toHaveTextContent('Checkpoint run')
    expect(note).toHaveTextContent('Its due date, 2027-01-21, is not after today.')
    expect(screen.queryByRole('group', { name: 'Target 3' })).not.toBeInTheDocument()
    // A later race date brings the checkpoint back.
    await setDate(user, RACE_DAY)
    expect(screen.queryByRole('list', { name: 'Left out' })).not.toBeInTheDocument()
    expect(target(3).getByLabelText('Due')).toHaveValue(CHECKPOINT_DUE)
  })

  it('keeps the person’s edits when another template is added, and their removals when the date moves', async () => {
    const user = setup()
    await user.type(screen.getByLabelText('Title'), 'Spring race')
    await pick(user, 'Marathon')
    expect(screen.getByLabelText('Title')).toHaveValue('Spring race')
    const weekly = target(1).getByLabelText('Value (km)')
    await user.clear(weekly)
    await user.type(weekly, '40')
    await user.click(target(2).getByRole('button', { name: 'Remove target 2' }))
    await pick(user, 'Read every week')
    expect(target(1).getByLabelText('Value (km)')).toHaveValue('40')
    expect(target(3).getByLabelText('Value (pages)')).toHaveValue('100')
    await setDate(user, RACE_DAY)
    // The removed longest-run target stays removed; the checkpoint takes its date.
    expect(target(2).getByLabelText('Goal type')).toHaveValue('checkpoint')
    expect(target(2).getByLabelText('Due')).toHaveValue(CHECKPOINT_DUE)
    expect(screen.queryByRole('group', { name: 'Target 4' })).not.toBeInTheDocument()

    // Unpicking a template takes its targets, and the milestone, away again.
    await pick(user, 'Marathon')
    expect(screen.getByLabelText('Goal kind')).toHaveValue('ongoing')
    expect(target(1).getByLabelText('Value (pages)')).toHaveValue('100')
    expect(screen.queryByRole('group', { name: 'Target 2' })).not.toBeInTheDocument()
  })

  it('keeps a hand-built target beside the template’s, and Start blank clears the form', async () => {
    const user = setup()
    await user.type(target(1).getByLabelText('Measure name'), 'Steps')
    await pick(user, 'Sleep enough')
    expect(target(1).getByLabelText('Value (min)')).toHaveValue('420')
    expect(target(2).getByLabelText('Measure name')).toHaveValue('Steps')
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    expect(target(3).getByLabelText('Measure')).toHaveValue('new')

    await user.click(startFrom().getByRole('button', { name: 'Start blank' }))
    expect(screen.getByLabelText('Title')).toHaveValue('')
    expect(target(1).getByLabelText('Measure name')).toHaveValue('')
    expect(screen.queryByRole('group', { name: 'Target 2' })).not.toBeInTheDocument()
    expect(startFrom().getByRole('button', { name: 'Sleep enough' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('stops offering a template whose targets would pass the cap', async () => {
    const user = setup()
    for (const name of ['Marathon', 'Half marathon', '10k', 'Run every week', 'Lose weight']) {
      await pick(user, name)
    }
    // Eleven targets so far: one more fits, a three-target race would not.
    expect(startFrom().getByRole('button', { name: 'Sleep enough' })).toBeEnabled()
    await pick(user, '10k')
    expect(startFrom().getByRole('button', { name: '10k' })).toBeEnabled()
    await pick(user, 'Sleep enough')
    await pick(user, 'Read every week')
    expect(startFrom().getByRole('button', { name: '10k' })).toBeDisabled()
    expect(startFrom().getByRole('button', { name: 'Sleep enough' })).toBeEnabled()
  })
})

describe('GoalBuilder: a habit that needs gear', () => {
  const treadmill = (): HTMLElement | null =>
    screen.queryByRole('checkbox', { name: 'Add the habit “Treadmill run”' })

  it.each(['Run every week', '10k', 'Half marathon', 'Marathon'])(
    'offers a treadmill run unticked on %s',
    async (name) => {
      const user = setup([], ['treadmill'])
      await pick(user, name)
      expect(treadmill()).not.toBeChecked()
      expect(screen.getByRole('checkbox', { name: 'Add the habit “Run”' })).toBeChecked()
    },
  )

  it('offers none without a treadmill, or on a template that is not about running', async () => {
    const user = setup([], ['bike'])
    await pick(user, 'Marathon')
    expect(treadmill()).not.toBeInTheDocument()
    await user.click(startFrom().getByRole('button', { name: 'Start blank' }))
    await pick(user, 'Read every week')
    expect(treadmill()).not.toBeInTheDocument()
  })

  it('leaves it out of the save while unticked', async () => {
    const user = setup([], ['treadmill'])
    await pick(user, 'Run every week')
    await save(user)
    await waitFor(() => expect(pushMock).toHaveBeenCalled())
    expect(createSeriesMock).toHaveBeenCalledOnce()
    expect(createSeriesMock.mock.lastCall?.[0]).toMatchObject({ title: 'Run' })
    // An outdoor habit takes the person's default visibility, as before.
    expect(createSeriesMock.mock.lastCall?.[0]).not.toHaveProperty('visibility')
  })

  it('once ticked, creates an ordinary tracked series and tells the goal nothing of gear', async () => {
    const user = setup([], ['treadmill'])
    await pick(user, 'Run every week')
    await user.click(treadmill()!)
    expect(treadmill()).toBeChecked()
    await user.click(screen.getByRole('checkbox', { name: 'Add the habit “Run”' }))
    await save(user)
    await waitFor(() => expect(pushMock).toHaveBeenCalled())

    expect(JSON.stringify(createGoalMock.mock.lastCall?.[0])).not.toMatch(/treadmill|gear|needs/i)
    expect(createSeriesMock).toHaveBeenCalledExactlyOnceWith({
      title: 'Treadmill run',
      freq: 'weekly',
      weekdays: [3],
      startMinutes: 420,
      durationMin: 30,
      tracked: true,
      weeklyTarget: 1,
      // Offered from owner-only gear, so never left to the default visibility.
      visibility: 'private',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    expect(linkSeriesMock).toHaveBeenCalledOnce()
  })

  it('keeps the tick while a second template is added and removed', async () => {
    const user = setup([], ['treadmill'])
    await pick(user, 'Run every week')
    await user.click(treadmill()!)
    await pick(user, 'Marathon')
    expect(treadmill()).toBeChecked()
    await pick(user, 'Marathon')
    expect(treadmill()).toBeChecked()
  })

  it('forgets the tick when the form is cleared', async () => {
    const user = setup([], ['treadmill'])
    await pick(user, 'Run every week')
    await user.click(treadmill()!)
    await user.click(startFrom().getByRole('button', { name: 'Start blank' }))
    await pick(user, 'Run every week')
    expect(treadmill()).not.toBeChecked()
  })

  it.each(['dark', 'light'])('has no axe violations with it shown (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(
      <GoalBuilder measures={[]} prefs={METRIC} today={TODAY} gear={['treadmill']} />,
    )
    await pick(userEvent.setup(), 'Run every week')
    expect(treadmill()).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('GoalBuilder: milestones and checkpoints by hand', () => {
  it('validates the target date as it is typed and on save', async () => {
    const user = setup()
    await user.selectOptions(screen.getByLabelText('Goal kind'), 'milestone')
    const date = screen.getByLabelText('Target date')
    expect(date).toHaveAttribute('min', '2027-02-18')
    await user.type(date, TODAY)
    expect(date).toHaveAttribute('aria-invalid', 'true')
    expect(date).toHaveAccessibleDescription('The target date must be after the goal starts')
    await user.type(screen.getByLabelText('Title'), 'Move house')
    await user.type(target(1).getByLabelText('Measure name'), 'Boxes')
    await user.type(target(1).getByLabelText('Value (kg)'), '5')
    await save(user)
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    expect(createGoalMock).not.toHaveBeenCalled()

    await setDate(user, '2027-03-01')
    expect(screen.getByLabelText('Target date')).not.toHaveAttribute('aria-invalid')
    await save(user)
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
    expect(createGoalMock.mock.lastCall?.[0]).toMatchObject({
      kind: 'milestone',
      targetDate: '2027-03-01',
    })
    expect(createGoalMock.mock.lastCall?.[0]).not.toHaveProperty('templateKeys')
    // A hand-built milestone has nothing to add afterwards.
    expect(createEventMock).not.toHaveBeenCalled()
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('offers a checkpoint only on a milestone, with a due date it requires', async () => {
    const user = setup()
    expect(target(1).queryByRole('option', { name: 'Checkpoint on the way' })).toBeNull()
    await user.selectOptions(screen.getByLabelText('Goal kind'), 'milestone')
    await setDate(user, '2027-06-01')
    await user.type(screen.getByLabelText('Title'), 'Move house')
    await user.selectOptions(target(1).getByLabelText('Goal type'), 'checkpoint')
    await user.type(target(1).getByLabelText('Measure name'), 'Boxes')
    await user.selectOptions(target(1).getByLabelText('Reach'), 'lte')
    await user.type(target(1).getByLabelText('Value (kg)'), '5')
    await save(user)
    expect(target(1).getByLabelText('Due')).toHaveAccessibleDescription('Enter a due date')
    expect(createGoalMock).not.toHaveBeenCalled()

    await user.type(target(1).getByLabelText('Due'), '2027-04-01')
    await save(user)
    await waitFor(() => expect(createGoalMock).toHaveBeenCalledOnce())
    expect(createGoalMock.mock.lastCall?.[0].targets[0]).toMatchObject({
      kind: 'checkpoint',
      comparator: 'lte',
      dueOn: '2027-04-01',
    })
  })

  it('turns a checkpoint into a plain reach target when the goal becomes ongoing', async () => {
    const user = setup()
    await user.selectOptions(screen.getByLabelText('Goal kind'), 'milestone')
    await user.selectOptions(target(1).getByLabelText('Goal type'), 'checkpoint')
    await user.type(target(1).getByLabelText('Due'), '2027-04-01')
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.selectOptions(target(2).getByLabelText('Goal type'), 'range')
    await user.selectOptions(screen.getByLabelText('Goal kind'), 'ongoing')
    expect(screen.queryByLabelText('Target date')).not.toBeInTheDocument()
    expect(target(1).getByLabelText('Goal type')).toHaveValue('reach')
    expect(target(1).getByLabelText('Due (optional)')).toHaveValue('2027-04-01')
    expect(target(2).getByLabelText('Goal type')).toHaveValue('range')
  })
})

describe('GoalBuilder: when something after the save fails', () => {
  async function saveMarathon(): Promise<void> {
    const user = setup()
    await pick(user, 'Marathon')
    await setDate(user, RACE_DAY)
    await save(user)
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
  }

  it('keeps the goal, opens it and says what was not added', async () => {
    createEventMock.mockResolvedValue({ error: 'Too many requests' })
    createSeriesMock.mockImplementation(async (input: { title: string }) =>
      input.title === 'Run' ? { data: { id: RUN_SERIES_ID } } : { error: 'Failed' },
    )
    linkSeriesMock.mockResolvedValue({ error: 'Failed to link habit' })
    await saveMarathon()

    expect(createGoalMock).toHaveBeenCalledOnce()
    expect(setDoneEventMock).not.toHaveBeenCalled()
    expect(toastErrorMock).toHaveBeenCalledOnce()
    const message = toastErrorMock.mock.lastCall?.[0] as string
    expect(message).toContain('Your goal is saved')
    expect(message).toContain('the event “Marathon”')
    expect(message).toContain('the habit “Run” (created, but not linked to this goal)')
    expect(message).toContain('the habit “Long run”')
  })

  it('reports an event that was created but could not be set as the goal’s event', async () => {
    setDoneEventMock.mockResolvedValue({ error: 'Failed to save goal' })
    await saveMarathon()
    expect(toastErrorMock).toHaveBeenCalledOnce()
    expect(toastErrorMock.mock.lastCall?.[0]).toContain(
      'the event “Marathon” (created, but not linked to this goal)',
    )
    expect(createSeriesMock).toHaveBeenCalledTimes(2)
  })

  it('reports a link that never answered as created but not linked', async () => {
    setDoneEventMock.mockRejectedValue(new Error('offline'))
    linkSeriesMock.mockRejectedValue(new Error('offline'))
    await saveMarathon()
    const message = toastErrorMock.mock.lastCall?.[0] as string
    expect(message).toContain('the event “Marathon” (created, but not linked to this goal)')
    expect(message).toContain('the habit “Long run” (created, but not linked to this goal)')
  })

  it('says what got no answer may be saved, not that it was not added', async () => {
    createEventMock.mockRejectedValue(new Error('offline'))
    createSeriesMock.mockRejectedValue(new Error('offline'))
    await saveMarathon()
    expect(createGoalMock).toHaveBeenCalledOnce()
    const message = toastErrorMock.mock.lastCall?.[0] as string
    expect(message).toBe(
      `Your goal is saved. ${UNCONFIRMED_NOTICE} Not confirmed: the event “Marathon”; the habit “Run”; the habit “Long run”.`,
    )
    expect(toastErrorMock.mock.calls.flat().join(' ')).not.toContain('not added')
  })

  it('lists a refusal and an unanswered request apart', async () => {
    createEventMock.mockResolvedValue({ error: 'Too many requests' })
    createSeriesMock.mockRejectedValue(new Error('offline'))
    await saveMarathon()
    const messages = toastErrorMock.mock.calls.map(([text]) => text as string)
    expect(messages).toContain(
      'Your goal is saved, but these were not added: the event “Marathon”.',
    )
    expect(messages.at(-1)).toContain('Not confirmed: the habit “Run”; the habit “Long run”.')
  })

  it('lists a request turned away by an older build as not added', async () => {
    createSeriesMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    await saveMarathon()
    const message = toastErrorMock.mock.lastCall?.[0] as string
    expect(message).toContain('not added: the habit “Run”; the habit “Long run”')
  })
})

describe('GoalBuilder: accessibility with templates', () => {
  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<GoalBuilder measures={[]} prefs={METRIC} today={TODAY} />)
    await pick(user, 'Marathon')
    await pick(user, 'Lose weight')
    await setDate(user, '2027-04-01')
    await save(user)
    expect(screen.getByRole('list', { name: 'Left out' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
