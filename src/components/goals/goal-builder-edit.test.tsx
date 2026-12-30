import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import type { ExistingMeasure } from '@/lib/goals/builder'
import type { StoredGoal, StoredTarget } from '@/lib/goals/builder-form'
import { KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import { GoalBuilder } from './goal-builder'

// The builder in edit mode (`/goals/[goalId]/edit`, cybond-specs#39 slice 3).

const pushMock = vi.hoisted(() => vi.fn())
const createGoalMock = vi.hoisted(() => vi.fn())
const updateGoalMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock }),
}))
vi.mock('@/server/actions/goals', () => ({
  createGoal: (input: unknown) => createGoalMock(input),
  updateGoal: (input: unknown) => updateGoalMock(input),
}))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn() }))

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const RUNS_ID = '33333333-3333-4333-8333-333333333333'
const WEIGHT_ID = '22222222-2222-4222-8222-222222222222'
const WEEKLY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'
const CHECKPOINT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002'
const LOSS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003'
const TODAY = '2027-02-17'
const MEASURES: readonly ExistingMeasure[] = [
  { id: WEIGHT_ID, name: 'Body weight', dimension: 'mass', freeUnit: null },
  { id: RUNS_ID, name: 'Run distance', dimension: 'distance', freeUnit: null },
]

function stored(fields: Partial<StoredTarget>): StoredTarget {
  return {
    id: WEEKLY_ID,
    measureId: RUNS_ID,
    label: 'Weekly distance',
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: 30,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
    ...fields,
  }
}

const MARATHON: StoredGoal = {
  id: GOAL_ID,
  title: 'Marathon',
  kind: 'milestone',
  startedOn: '2027-01-10',
  targetDate: '2027-10-10',
  targets: [
    stored({}),
    stored({
      id: CHECKPOINT_ID,
      label: 'Checkpoint run',
      kind: 'checkpoint',
      window: 'entry',
      aggregation: 'max',
      comparator: 'gte',
      value: 10,
      dueOn: '2027-08-01',
    }),
    stored({
      id: LOSS_ID,
      measureId: WEIGHT_ID,
      label: 'Race weight',
      kind: 'change',
      window: 'entry',
      aggregation: 'latest',
      value: -5,
      baseline: 82,
    }),
  ],
}

beforeEach(() => {
  pushMock.mockReset()
  createGoalMock.mockReset()
  updateGoalMock.mockReset()
  updateGoalMock.mockResolvedValue({ data: { id: GOAL_ID } })
  toastErrorMock.mockReset()
})

const MOVE_NAME = 'Move checkpoints by the same number of days'

/** What the move choice says it does: only checkpoints still on their saved dates follow. */
function moveNote(moved: string): string {
  return (
    `The target date moves ${moved}. Ticked, each checkpoint still on its saved date moves ` +
    'with it; one you added or re-dated here stays as typed. Unticked, every checkpoint keeps ' +
    'its due date.'
  )
}

/** What a moved target date says of the goal's linked done event (#279). */
function doneEventNote(title: string): string {
  return (
    `“${title}” stays this goal’s done event and keeps its own date: moving the target ` +
    'date does not move it. If the day changed too, move the event on the calendar.'
  )
}

function target(n: number): ReturnType<typeof within> {
  return within(screen.getByRole('group', { name: `Target ${n}` }))
}

function renderEdit(goal: StoredGoal = MARATHON): void {
  render(<GoalBuilder measures={MEASURES} prefs={IMPERIAL} today={TODAY} edit={goal} />)
}

async function save(): Promise<Record<string, unknown> & { targets: Record<string, unknown>[] }> {
  await userEvent.setup().click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(updateGoalMock).toHaveBeenCalledTimes(1))
  return updateGoalMock.mock.lastCall?.[0]
}

describe('GoalBuilder editing a goal', () => {
  it('opens filled in from the stored goal, in the owner’s units', () => {
    renderEdit()
    expect(screen.getByLabelText('Title')).toHaveValue('Marathon')
    expect(screen.getByLabelText('Goal kind')).toHaveValue('milestone')
    expect(screen.getByLabelText('Target date')).toHaveValue('2027-10-10')
    expect(target(1).getByLabelText('Measure')).toHaveValue(RUNS_ID)
    expect(target(1).getByLabelText('Value (mi)')).toHaveValue('18.64')
    expect(target(2).getByLabelText('Goal type')).toHaveValue('checkpoint')
    expect(target(2).getByLabelText('Due')).toHaveValue('2027-08-01')
    expect(target(3).getByLabelText('Amount (lb)')).toHaveValue('11')
    expect(target(3).getByLabelText('Direction')).toHaveValue('down')
  })

  it('offers no templates and no follow-ups, and a way back', () => {
    renderEdit()
    expect(screen.queryByRole('group', { name: 'Start from' })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Also add' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create goal' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      `/goals/${GOAL_ID}`,
    )
  })

  it('saves through updateGoal, naming each stored target, then opens the goal', async () => {
    const user = userEvent.setup()
    renderEdit()
    await user.clear(screen.getByLabelText('Title'))
    await user.type(screen.getByLabelText('Title'), 'Berlin marathon')
    await user.clear(target(1).getByLabelText('Value (mi)'))
    await user.type(target(1).getByLabelText('Value (mi)'), '20')
    const input = await save()

    expect(input).toMatchObject({
      id: GOAL_ID,
      title: 'Berlin marathon',
      kind: 'milestone',
      targetDate: '2027-10-10',
      measures: [],
    })
    expect(input).not.toHaveProperty('templateKeys')
    expect(input.targets.map((t) => t.id)).toEqual([WEEKLY_ID, CHECKPOINT_ID, LOSS_ID])
    // The retyped number is converted; the untouched ones are sent as stored.
    expect(input.targets[0]?.value).toBe(20 * KM_PER_MILE)
    expect(input.targets[1]).toMatchObject({ value: 10, dueOn: '2027-08-01' })
    expect(input.targets[2]).toMatchObject({ value: -5, baseline: 82 })
    expect(createGoalMock).not.toHaveBeenCalled()
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
  })

  it('keeps the edits and shows only the update notice when an older build saves', async () => {
    const user = userEvent.setup()
    updateGoalMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    renderEdit()
    await user.clear(screen.getByLabelText('Title'))
    await user.type(screen.getByLabelText('Title'), 'Berlin marathon')
    await save()

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled())
    expect(screen.getByLabelText('Title')).toHaveValue('Berlin marathon')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('shows a stored starting value read-only: an edit never re-captures it', async () => {
    const user = userEvent.setup()
    renderEdit()
    const baseline = target(3).getByLabelText('Starting value (lb)')
    expect(baseline).toHaveValue('180.8')
    expect(baseline).toHaveAttribute('readonly')
    expect(baseline).toHaveAccessibleDescription(
      'Kept from when this target was made. Editing a goal never changes it.',
    )
    // A change of measure is a new target, which takes a starting value of its own.
    await user.selectOptions(target(3).getByLabelText('Measure'), RUNS_ID)
    expect(target(3).getByLabelText('Starting value (mi)')).not.toHaveAttribute('readonly')
  })

  it('keeps checkpoint due dates when the target date moves, unless asked to move them', async () => {
    const user = userEvent.setup()
    renderEdit()
    const name = MOVE_NAME
    expect(screen.queryByRole('checkbox', { name })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    const move = screen.getByRole('checkbox', { name })
    expect(move).not.toBeChecked()
    expect(move).toHaveAccessibleDescription(moveNote('14 days later'))
    const kept = await save()
    expect(kept).toMatchObject({ targetDate: '2027-10-24' })
    expect(kept.targets[1]).toMatchObject({ id: CHECKPOINT_ID, dueOn: '2027-08-01' })

    updateGoalMock.mockClear()
    await user.click(move)
    const moved = await save()
    expect(moved.targets[1]).toMatchObject({ id: CHECKPOINT_ID, dueOn: '2027-08-15' })
  })

  it('moves only the checkpoints this edit left alone', async () => {
    const user = userEvent.setup()
    const second = stored({
      ...MARATHON.targets[1],
      id: LOSS_ID,
      label: 'Second checkpoint',
      dueOn: '2027-09-01',
    })
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0]!, MARATHON.targets[1]!, second] })
    // The person re-dates one checkpoint, then moves the target date and asks for the shift.
    fireEvent.change(target(3).getByLabelText('Due'), { target: { value: '2027-09-20' } })
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    await user.click(screen.getByRole('checkbox', { name: MOVE_NAME }))
    const sent = await save()
    expect(sent.targets[1]).toMatchObject({ id: CHECKPOINT_ID, dueOn: '2027-08-15' })
    expect(sent.targets[2]).toMatchObject({ id: LOSS_ID, dueOn: '2027-09-20' })
  })

  it('refuses a move that puts a checkpoint before the goal starts, and saves nothing', async () => {
    const user = userEvent.setup()
    const early = stored({ ...MARATHON.targets[1], dueOn: '2027-01-20' })
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0]!, early] })
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-09-10' } })
    await user.click(screen.getByRole('checkbox', { name: MOVE_NAME }))
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    // The field still shows the saved date, so the message names where the move put it.
    const due = target(2).getByLabelText('Due')
    expect(due).toHaveValue('2027-01-20')
    expect(due).toHaveAccessibleDescription(
      'A checkpoint cannot be before the goal starts: moved with the target date, it would be ' +
        'due Dec 21, 2026. Change its due date, or untick the move.',
    )
    expect(updateGoalMock).not.toHaveBeenCalled()
  })

  it('counts an earlier target date in days, and hides the choice when nothing would move', () => {
    renderEdit()
    const date = screen.getByLabelText('Target date')
    fireEvent.change(date, { target: { value: '2027-10-09' } })
    expect(screen.getByRole('checkbox')).toHaveAccessibleDescription(moveNote('1 day earlier'))
    fireEvent.change(date, { target: { value: '2027-10-10' } })
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('offers the move only while a saved checkpoint is still on its saved date', () => {
    renderEdit()
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(screen.getByRole('checkbox', { name: MOVE_NAME })).toBeInTheDocument()
    // Re-dated here, the goal's one checkpoint stays as typed: there is nothing left to move.
    const due = target(2).getByLabelText('Due')
    fireEvent.change(due, { target: { value: '2027-08-20' } })
    expect(screen.queryByRole('checkbox', { name: MOVE_NAME })).not.toBeInTheDocument()
    // Back on its saved date it would move again.
    fireEvent.change(due, { target: { value: '2027-08-01' } })
    expect(screen.getByRole('checkbox', { name: MOVE_NAME })).toBeInTheDocument()
  })

  it('forgets a ticked move once the choice hides, so it never comes back ticked (#279)', async () => {
    const user = userEvent.setup()
    renderEdit()
    const date = screen.getByLabelText('Target date')
    fireEvent.change(date, { target: { value: '2027-10-24' } })
    await user.click(screen.getByRole('checkbox', { name: MOVE_NAME }))
    // Back on the saved date the choice hides; moved again, it asks afresh.
    fireEvent.change(date, { target: { value: '2027-10-10' } })
    expect(screen.queryByRole('checkbox', { name: MOVE_NAME })).not.toBeInTheDocument()
    fireEvent.change(date, { target: { value: '2027-10-17' } })
    expect(screen.getByRole('checkbox', { name: MOVE_NAME })).not.toBeChecked()
    const sent = await save()
    expect(sent.targets[1]).toMatchObject({ id: CHECKPOINT_ID, dueOn: '2027-08-01' })
  })

  it('says a moved target date leaves the linked done event on its own date (#279)', () => {
    renderEdit({ ...MARATHON, doneEventTitle: 'City marathon' })
    const note = doneEventNote('City marathon')
    expect(screen.queryByText(note)).not.toBeInTheDocument()
    const date = screen.getByLabelText('Target date')
    fireEvent.change(date, { target: { value: '2027-10-24' } })
    expect(screen.getByText(note)).toBeInTheDocument()
    // Back on its saved date there is nothing to say.
    fireEvent.change(date, { target: { value: '2027-10-10' } })
    expect(screen.queryByText(note)).not.toBeInTheDocument()
  })

  it('says nothing of a done event when the milestone has none', () => {
    renderEdit({ ...MARATHON, doneEventTitle: null })
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(screen.queryByText(/done event/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Goal kind'), { target: { value: 'ongoing' } })
    expect(screen.queryByText(/done event/)).not.toBeInTheDocument()
  })

  it('says a milestone made ongoing loses its done event, which stays on the calendar (#279)', () => {
    renderEdit({ ...MARATHON, doneEventTitle: 'City marathon' })
    const note =
      '“City marathon” stops being this goal’s done event when you save: only a milestone ' +
      'has one. The event stays on your calendar.'
    expect(screen.queryByText(note)).not.toBeInTheDocument()
    const kind = screen.getByLabelText('Goal kind')
    fireEvent.change(kind, { target: { value: 'ongoing' } })
    expect(screen.getByText(note)).toBeInTheDocument()
    // A milestone again, it keeps the event: nothing to say.
    fireEvent.change(kind, { target: { value: 'milestone' } })
    expect(screen.queryByText(note)).not.toBeInTheDocument()
  })

  it('does not offer the move for a checkpoint added in this edit', async () => {
    const user = userEvent.setup()
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0] as StoredTarget] })
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.selectOptions(target(2).getByLabelText('Goal type'), 'checkpoint')
    fireEvent.change(target(2).getByLabelText('Due'), { target: { value: '2027-08-01' } })
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(screen.queryByRole('checkbox', { name: MOVE_NAME })).not.toBeInTheDocument()
  })

  it('refuses a target added here that is due today, on its Due field: it starts today', async () => {
    const user = userEvent.setup()
    renderEdit()
    // A saved target may still be due from today on.
    expect(target(2).getByLabelText('Due')).toHaveAttribute('min', TODAY)
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.selectOptions(target(4).getByLabelText('Measure'), RUNS_ID)
    await user.type(target(4).getByLabelText('Value (mi)'), '26')
    const due = target(4).getByLabelText('Due (optional)')
    expect(due).toHaveAttribute('min', '2027-02-18')
    fireEvent.change(due, { target: { value: TODAY } })
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    expect(due).toHaveAccessibleDescription(
      'This target starts today, so its due date must be after today',
    )
    expect(updateGoalMock).not.toHaveBeenCalled()

    fireEvent.change(due, { target: { value: '2027-02-18' } })
    const sent = await save()
    expect(sent.targets[3]).toMatchObject({ measureId: RUNS_ID, dueOn: '2027-02-18' })
    expect(sent.targets[3]).not.toHaveProperty('id')
  })

  it('refuses a saved checkpoint dated outside the goal, on its Due field, until it is re-dated', async () => {
    const user = userEvent.setup()
    // Saved before checkpoints were bound to the goal: after its target date, untouched here.
    const late = stored({ ...MARATHON.targets[1], dueOn: '2027-11-01' })
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0]!, late] })
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    const due = target(2).getByLabelText('Due')
    expect(due).toHaveAccessibleDescription('A checkpoint cannot be after the target date')
    expect(updateGoalMock).not.toHaveBeenCalled()

    fireEvent.change(due, { target: { value: '2027-10-10' } })
    const sent = await save()
    expect(sent.targets[1]).toMatchObject({ id: CHECKPOINT_ID, dueOn: '2027-10-10' })
  })

  it('refuses a saved checkpoint dated before the goal started, on its Due field', async () => {
    const early = stored({ ...MARATHON.targets[1], dueOn: '2027-01-09' })
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0]!, early] })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save changes' }))
    expect(target(2).getByLabelText('Due')).toHaveAccessibleDescription(
      'A checkpoint cannot be before the goal starts',
    )
    expect(updateGoalMock).not.toHaveBeenCalled()
  })

  it('has no checkpoints to move on a goal without one', () => {
    renderEdit({ ...MARATHON, targets: [MARATHON.targets[0] as StoredTarget] })
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('saves a milestone whose own date has passed, but refuses a changed date that is not after today', async () => {
    const user = userEvent.setup()
    // A goal already over: its checkpoint is behind today, inside the goal.
    const past = MARATHON.targets.map((t) =>
      t.kind === 'checkpoint' ? { ...t, dueOn: '2026-08-01' } : t,
    )
    renderEdit({ ...MARATHON, startedOn: '2026-01-10', targetDate: '2026-10-10', targets: past })
    const date = screen.getByLabelText('Target date')
    expect(date).not.toHaveAttribute('aria-invalid')
    expect(await save()).toMatchObject({ targetDate: '2026-10-10' })

    updateGoalMock.mockClear()
    fireEvent.change(date, { target: { value: TODAY } })
    expect(date).toHaveAccessibleDescription('The target date must be after the goal starts')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    expect(updateGoalMock).not.toHaveBeenCalled()
  })

  it('shows the server’s refusal and stays on the form', async () => {
    updateGoalMock.mockResolvedValue({ error: 'Goal not found' })
    renderEdit()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Goal not found')
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('shows field errors and does not save', async () => {
    const user = userEvent.setup()
    renderEdit()
    await user.clear(screen.getByLabelText('Title'))
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(screen.getByLabelText('Title')).toHaveAccessibleDescription('Enter a title')
    expect(updateGoalMock).not.toHaveBeenCalled()
  })

  it('has no accessibility violations, with the move choice and done event note showing', async () => {
    const edit = { ...MARATHON, doneEventTitle: 'City marathon' }
    const { container } = render(
      <GoalBuilder measures={MEASURES} prefs={IMPERIAL} today={TODAY} edit={edit} />,
    )
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '2027-10-24' } })
    expect(await axe(container)).toHaveNoViolations()
    // Made ongoing, the note on losing the done event shows instead.
    fireEvent.change(screen.getByLabelText('Goal kind'), { target: { value: 'ongoing' } })
    expect(screen.getByText(/stops being this goal’s done event/)).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
