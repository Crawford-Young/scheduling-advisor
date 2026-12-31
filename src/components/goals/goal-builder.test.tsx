import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { GOAL_SAVE_FAILED } from '@/lib/schemas/goals'
import { KG_PER_LB, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import type { ExistingMeasure } from '@/lib/goals/builder'
import { GoalBuilder } from './goal-builder'

const pushMock = vi.hoisted(() => vi.fn())
const createGoalMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock }),
}))
vi.mock('@/server/actions/goals', () => ({ createGoal: (input: unknown) => createGoalMock(input) }))
// The builder's follow-up writes (template goals only): never reached by a hand-built goal.
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn() }))

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const RUNS: ExistingMeasure = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Distance',
  dimension: 'distance',
  freeUnit: null,
}
const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const TODAY = '2027-02-17'

beforeEach(() => {
  pushMock.mockReset()
  createGoalMock.mockReset()
  toastErrorMock.mockReset()
})

function target(n: number): ReturnType<typeof within> {
  return within(screen.getByRole('group', { name: `Target ${n}` }))
}

describe('GoalBuilder', () => {
  it('creates a goal with a new weight measure, converting lb to kg, then opens it', async () => {
    const user = userEvent.setup()
    createGoalMock.mockResolvedValue({ data: { id: GOAL_ID } })
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Get lighter')
    const t1 = target(1)
    await user.type(t1.getByLabelText('Measure name'), 'Weight')
    await user.selectOptions(t1.getByLabelText('Reach'), 'lte')
    await user.type(t1.getByLabelText('Value (lb)'), '170')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/goals/${GOAL_ID}`))
    const input = createGoalMock.mock.lastCall?.[0]
    expect(input).toMatchObject({
      title: 'Get lighter',
      measures: [{ name: 'Weight', dimension: 'mass' }],
      targets: [{ kind: 'reach', comparator: 'lte', label: 'Weight' }],
    })
    expect(input.targets[0].value).toBeCloseTo(170 * KG_PER_LB, 9)
    expect(input.targets[0].measureId).toBe(input.measures[0].id)
  })

  it('shows each field error next to its field and announces the form error', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.click(screen.getByRole('button', { name: 'Create goal' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Check the highlighted fields.')
    // Focus goes to the first field at fault, not left on the button.
    expect(document.activeElement).toBe(document.querySelector('[aria-invalid="true"]'))
    const title = screen.getByLabelText('Title')
    expect(title).toHaveAttribute('aria-invalid', 'true')
    expect(title).toHaveAccessibleDescription('Enter a title')
    expect(target(1).getByLabelText('Measure name')).toHaveAccessibleDescription('Name the measure')
    expect(target(1).getByLabelText('Value (lb)')).toHaveAccessibleDescription('Enter a number')
    expect(createGoalMock).not.toHaveBeenCalled()
  })

  it('says it again when Enter is refused a second time from the same field', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), '{Enter}')
    const first = screen.getByRole('alert')
    await user.keyboard('{Enter}')
    const second = screen.getByRole('alert')
    expect(second).toHaveTextContent('Check the highlighted fields.')
    // A new node is what gets read out; the same one with the same words is not.
    expect(second).not.toBe(first)
  })

  it('reads an existing measure in a weekly range, with a change target added and one removed', async () => {
    const user = userEvent.setup()
    createGoalMock.mockResolvedValue({ data: { id: GOAL_ID } })
    render(<GoalBuilder measures={[RUNS]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Run')
    await user.selectOptions(target(1).getByLabelText('Measure'), RUNS.id)
    await user.selectOptions(target(1).getByLabelText('Goal type'), 'range')
    expect(target(1).queryByLabelText('Reach')).not.toBeInTheDocument()
    expect(target(1).queryByLabelText('Due (optional)')).not.toBeInTheDocument()
    // A range on each entry reads every entry: no aggregation to choose.
    expect(target(1).queryByLabelText('Using')).not.toBeInTheDocument()
    await user.selectOptions(target(1).getByLabelText('Judged'), 'week')
    await user.selectOptions(target(1).getByLabelText('Using'), 'sum')
    await user.type(target(1).getByLabelText('Low (mi)'), '10')
    await user.type(target(1).getByLabelText('High (mi)'), '20')

    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.click(target(3).getByRole('button', { name: 'Remove target 3' }))
    expect(screen.queryByRole('group', { name: 'Target 3' })).not.toBeInTheDocument()
    const t2 = target(2)
    await user.type(t2.getByLabelText('Measure name'), 'Weight')
    await user.type(t2.getByLabelText('Target name (optional)'), 'Lose 5 lb')
    await user.selectOptions(t2.getByLabelText('Goal type'), 'change')
    await user.selectOptions(t2.getByLabelText('Direction'), 'up')
    await user.type(t2.getByLabelText('Starting value (lb)'), '150')
    await user.type(t2.getByLabelText('Amount (lb)'), '5')
    // The picker offers today onward: a past due date would be missed on arrival.
    expect(t2.getByLabelText('Due (optional)')).toHaveAttribute('min', TODAY)
    await user.type(t2.getByLabelText('Due (optional)'), '2027-06-01')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))

    await waitFor(() => expect(createGoalMock).toHaveBeenCalledOnce())
    const input = createGoalMock.mock.lastCall?.[0]
    expect(input.targets[0]).toMatchObject({ measureId: RUNS.id, kind: 'range', window: 'week' })
    expect(input.targets[0].valueHi).toBeCloseTo(20 * KM_PER_MILE, 9)
    expect(input.targets[1]).toMatchObject({
      label: 'Lose 5 lb',
      kind: 'change',
      dueOn: '2027-06-01',
    })
    expect(input.targets[1].value).toBeCloseTo(5 * KG_PER_LB, 9)
  })

  it('a free measure asks for its unit; a count target names no unit', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.selectOptions(target(1).getByLabelText('It measures'), 'free')
    await user.type(target(1).getByLabelText('Unit'), 'pages')
    expect(target(1).getByLabelText('Value (pages)')).toBeInTheDocument()
    await user.selectOptions(target(1).getByLabelText('Using'), 'count')
    expect(target(1).getByLabelText('Value')).toBeInTheDocument()
  })

  it('shows the server refusal and lets the person retry', async () => {
    const user = userEvent.setup()
    createGoalMock.mockResolvedValue({ error: 'A measure with that name already exists' })
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Again')
    await user.type(target(1).getByLabelText('Measure name'), 'Weight')
    await user.type(target(1).getByLabelText('Value (lb)'), '150')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A measure with that name already exists',
    )
    expect(pushMock).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create goal' })).toBeEnabled())
  })

  it('lets a new goal be sent again when the server answers that it failed', async () => {
    const user = userEvent.setup()
    createGoalMock.mockResolvedValueOnce({ error: GOAL_SAVE_FAILED })
    render(<GoalBuilder measures={[RUNS]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Again')
    await user.selectOptions(target(1).getByLabelText('Measure'), RUNS.id)
    await user.type(target(1).getByLabelText('Value (mi)'), '3')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(GOAL_SAVE_FAILED)
    expect(screen.queryByRole('button', { name: 'Reload' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Create goal' }))
    await waitFor(() => expect(createGoalMock).toHaveBeenCalledTimes(2))
  })

  it('makes no second goal: sends nothing more when no answer came', async () => {
    const user = userEvent.setup()
    createGoalMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<GoalBuilder measures={[RUNS]} prefs={IMPERIAL} today={TODAY} />)
    const title = screen.getByLabelText('Title')
    await user.type(title, 'Again')
    await user.selectOptions(target(1).getByLabelText('Measure'), RUNS.id)
    await user.type(target(1).getByLabelText('Value (mi)'), '3')
    const create = screen.getByRole('button', { name: 'Create goal' })
    await user.click(create)
    expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    await waitFor(() => expect(create).toBeEnabled())
    expect(create).toHaveAttribute('aria-disabled', 'true')
    await user.click(create)
    await user.type(title, '{Enter}')
    expect(createGoalMock).toHaveBeenCalledOnce()
    expect(title).toHaveValue('Again')
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('keeps the draft and shows only the update notice when an older build saves', async () => {
    const user = userEvent.setup()
    createGoalMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Kept')
    await user.type(target(1).getByLabelText('Measure name'), 'Weight')
    await user.type(target(1).getByLabelText('Value (lb)'), '150')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create goal' })).toBeEnabled())
    expect(screen.getByLabelText('Title')).toHaveValue('Kept')
    expect(target(1).getByLabelText('Value (lb)')).toHaveValue('150')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('takes a decimal comma, and says what to type for a number that reads two ways', async () => {
    const user = userEvent.setup()
    createGoalMock.mockResolvedValue({ data: { id: GOAL_ID } })
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.type(screen.getByLabelText('Title'), 'Lighter')
    await user.type(target(1).getByLabelText('Measure name'), 'Weight')
    const value = target(1).getByLabelText('Value (lb)')
    expect(value).toHaveAttribute('inputmode', 'decimal')
    await user.type(value, '1,000')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))
    expect(await screen.findByText('Write 1000 or 1 instead of 1,000')).toBeInTheDocument()
    expect(value).toHaveValue('1,000')
    expect(createGoalMock).not.toHaveBeenCalled()

    await user.clear(value)
    await user.type(value, '82,5')
    await user.click(screen.getByRole('button', { name: 'Create goal' }))
    await waitFor(() => expect(createGoalMock).toHaveBeenCalled())
    const sent = createGoalMock.mock.calls[0]![0] as { targets: { value: number }[] }
    expect(sent.targets[0]!.value).toBeCloseTo(82.5 * KG_PER_LB)
  })

  it('stops offering Add target at the cap', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    for (let i = 1; i < 12; i += 1) {
      await user.click(screen.getByRole('button', { name: 'Add target' }))
    }
    expect(screen.queryByRole('button', { name: 'Add target' })).not.toBeInTheDocument()
  })

  it.each(['dark', 'light'])(
    'has no axe violations with errors shown (%s theme)',
    async (theme) => {
      document.documentElement.className = theme
      const user = userEvent.setup()
      const { container } = render(<GoalBuilder measures={[RUNS]} prefs={IMPERIAL} today={TODAY} />)
      await user.click(screen.getByRole('button', { name: 'Create goal' }))
      expect(await axe(container)).toHaveNoViolations()
    },
  )
})

describe('GoalBuilder — focus after removing a target', () => {
  it.each([
    [1, 'Remove target 1'],
    [3, 'Remove target 2'],
  ])('removing target %i focuses %s', async (removed, next) => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.click(screen.getByRole('button', { name: 'Add target' }))

    await user.click(screen.getByRole('button', { name: `Remove target ${removed}` }))

    expect(screen.getByRole('button', { name: next })).toHaveFocus()
  })

  it('says each removal, the second one again', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    const said = (): HTMLElement => screen.getByText('Target removed.')

    await user.click(screen.getByRole('button', { name: 'Remove target 3' }))
    const first = said()
    await user.click(screen.getByRole('button', { name: 'Remove target 2' }))

    expect(said()).not.toBe(first)
    expect(said().closest('[role="status"]')).not.toBeNull()
  })

  it('keeps its hidden status line first, where it adds no space', () => {
    const { container } = render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)

    const first = container.querySelector('form')!.firstElementChild!

    expect(first).toHaveAttribute('role', 'status')
    expect(first).toHaveClass('sr-only')
  })

  it('focuses Add target when one target is left', async () => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.click(screen.getByRole('button', { name: 'Add target' }))

    await user.click(screen.getByRole('button', { name: 'Remove target 2' }))

    expect(screen.getByRole('button', { name: 'Add target' })).toHaveFocus()
  })
})

describe('GoalBuilder — scrolling after a removed target', () => {
  it.each([
    ['pointer', true],
    ['keyboard', false],
  ])('by %s focuses with preventScroll %s', async (by, preventScroll) => {
    const user = userEvent.setup()
    render(<GoalBuilder measures={[]} prefs={IMPERIAL} today={TODAY} />)
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    await user.click(screen.getByRole('button', { name: 'Add target' }))
    const focus = vi.spyOn(screen.getByRole('button', { name: 'Remove target 2' }), 'focus')
    const remove = screen.getByRole('button', { name: 'Remove target 1' })

    if (by === 'pointer') await user.click(remove)
    else {
      remove.focus()
      await user.keyboard('{Enter}')
    }

    expect(focus).toHaveBeenCalledWith({ preventScroll })
  })
})
