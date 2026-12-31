import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PUSH_UP_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { sessionPlanSchema, type SessionItem, type SessionPlan } from '@/lib/schemas/session-plan'
import { SessionPlanView } from './session-plan-view'

// Editing a session's plan by hand (cybond-specs#2), driven through the session
// view: what the person sees and presses, and what reaches the save action.

import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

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
vi.mock('@/lib/timer-audio', () => ({
  unlockTimerAudio: vi.fn(),
  playSegmentCue: vi.fn(),
  playDoneCue: vi.fn(),
  playStartCue: vi.fn(),
}))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const START_AT = new Date(2026, 10, 30, 17, 15).toISOString()
const MAX_ITEMS = 50
const STALE_MESSAGE =
  'This plan changed while you were editing. Reload the page to see the latest version.'

const PUSH_UP: SessionItem = {
  id: 'pushup',
  name: 'Push-up',
  variant: 'Incline push-up',
  dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
  cues: ['Brace your core', 'Elbows at 45°'],
  diagram: PUSH_UP_DIAGRAM,
}
// Text and shapes a rebuild would tidy: an untouched exercise must keep them.
const UNTIDY: SessionItem = {
  id: 'untidy',
  name: ' Glute bridge ',
  dose: { kind: 'sets', sets: 2, repsMin: 6, repsMax: 6, restSec: 0, perSide: false },
  cues: ['  Squeeze at the top  ', 'Slow down\nand breathe'],
}
const PLANK: SessionItem = {
  id: 'plank',
  name: 'Side plank',
  dose: { kind: 'hold', holds: 2, holdSec: 30, perSide: true },
  cues: [],
}
const WALK: SessionItem = {
  id: 'walk',
  name: 'Walk',
  dose: { kind: 'duration', minutes: 5 },
  cues: [],
}
const FINISHER: SessionItem = {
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
      { id: 'jog', name: 'Jog in place', dose: { kind: 'duration', minutes: 1 } },
    ],
  },
  cues: [],
}

function planOf(...items: SessionItem[]): SessionPlan {
  return { routes: [{ id: 'main', name: 'Main', items: items as [SessionItem] }] }
}

const PLAN = planOf(PUSH_UP, UNTIDY, PLANK, WALK, FINISHER)
const ORDER = ['Push-up', 'Glute bridge', 'Side plank', 'Walk', 'Finisher']

const TWO_ROUTES: SessionPlan = {
  routes: [
    { id: 'bw', name: 'Bodyweight', items: [PUSH_UP] },
    { id: 'wt', name: 'Weights', items: [WALK, PLANK] },
  ],
}

interface Payload {
  readonly eventId: string
  readonly base: SessionPlan | null
  readonly plan: SessionPlan
}

const originalMatchMedia = window.matchMedia

beforeEach(() => {
  saveSessionPlan.mockReset()
  saveSessionPlan.mockResolvedValue({ data: { success: true } })
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

function view(plan: SessionPlan | null): React.JSX.Element {
  return (
    <SessionPlanView
      canCheckIn
      eventId={EVENT_ID}
      title="Strength"
      startAt={START_AT}
      checkIn={null}
      plan={plan}
      durationMin={45}
    />
  )
}

/** Renders the session and opens the editor. */
async function openEditor(plan: SessionPlan = PLAN): Promise<{
  readonly user: UserEvent
  readonly rerender: (next: SessionPlan) => void
}> {
  const user = userEvent.setup()
  const rendered = render(view(plan))
  await user.click(screen.getByRole('button', { name: 'Edit plan' }))
  return { user, rerender: (next) => rendered.rerender(view(next)) }
}

function exercises(): HTMLElement {
  return screen.getByRole('list', { name: 'Exercises' })
}

function rows(): HTMLElement[] {
  return Array.from(exercises().children) as HTMLElement[]
}

function row(name: string): HTMLElement {
  return within(exercises()).getByRole('listitem', { name })
}

/** The rows' names, in order, read off each row's heading. */
function rowNames(): string[] {
  return rows().map((li) => within(li).getAllByRole('heading')[0]!.textContent!.trim())
}

function toggle(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Edit, ${name}` })
}

async function openRow(user: UserEvent, name: string): Promise<HTMLElement> {
  const li = row(name)
  const button = within(li).getByRole('button', { name: `Edit, ${name}` })
  if (button.getAttribute('aria-expanded') !== 'true') await user.click(button)
  return li
}

/** The circuit's exercises, inside an open circuit row. */
function circuitParts(li: HTMLElement): HTMLElement[] {
  return within(li).queryAllByRole('group', { name: /^Circuit exercise \d+$/ })
}

/** The exercise's own field: not one belonging to a circuit's exercise. */
function queryField(li: HTMLElement, label: string | RegExp): HTMLInputElement | null {
  const parts = circuitParts(li)
  const own = within(li)
    .queryAllByLabelText(label)
    .filter((el) => !parts.some((part) => part.contains(el)))
  expect(own.length).toBeLessThanOrEqual(1)
  return (own[0] as HTMLInputElement | undefined) ?? null
}

function field(li: HTMLElement, label: string | RegExp): HTMLInputElement {
  const found = queryField(li, label)
  if (found === null) throw new Error(`No field ${String(label)}`)
  return found
}

function setField(li: HTMLElement, label: string | RegExp, value: string): void {
  fireEvent.change(field(li, label), { target: { value } })
}

async function chooseType(user: UserEvent, control: HTMLElement, type: string): Promise<void> {
  await user.click(control)
  await user.click(screen.getByRole('option', { name: type }))
}

function bar(): HTMLElement {
  return screen.getByRole('group', { name: 'Session actions' })
}

async function save(user: UserEvent): Promise<void> {
  await user.click(within(bar()).getByRole('button', { name: 'Save plan' }))
}

function payload(): Payload {
  expect(saveSessionPlan).toHaveBeenCalledTimes(1)
  return saveSessionPlan.mock.calls[0]![0] as Payload
}

function savedItems(route = 0): SessionItem[] {
  const sent = payload()
  expect(sessionPlanSchema.safeParse(sent.plan).success).toBe(true)
  return sent.plan.routes[route]!.items
}

async function expectClosed(): Promise<void> {
  await waitFor(() =>
    expect(screen.queryByRole('list', { name: 'Exercises' })).not.toBeInTheDocument(),
  )
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit plan' })).toHaveFocus())
}

async function expectProblem(element: () => HTMLElement, message: string | null): Promise<void> {
  await waitFor(() => expect(element()).toHaveFocus())
  expect(element()).toHaveAttribute('aria-invalid', 'true')
  if (message !== null) {
    expect(element()).toHaveAccessibleDescription(
      new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )
  }
  expect(saveSessionPlan).not.toHaveBeenCalled()
}

describe('plan editor: the closed rows', () => {
  it('lists every exercise in order with its number, name and dose', async () => {
    await openEditor()

    expect(rowNames()).toEqual(ORDER)
    expect(rows()[0]).toHaveTextContent('01')
    expect(rows()[0]).toHaveTextContent('3 sets of 5 to 8, rest 90 s')
    expect(rows()[2]).toHaveTextContent('2 holds of 30 s each side')
  })

  it('gives each row Edit, Move and Remove buttons named for it, none open', async () => {
    await openEditor()

    for (const name of ORDER) {
      const li = within(row(name))
      expect(li.getByRole('button', { name: `Edit, ${name}` })).toHaveAttribute(
        'aria-expanded',
        'false',
      )
      expect(li.getByRole('button', { name: `Move ${name} up` })).toBeInTheDocument()
      expect(li.getByRole('button', { name: `Move ${name} down` })).toBeInTheDocument()
      expect(li.getByRole('button', { name: `Remove ${name}` })).toBeInTheDocument()
      expect(li.queryByLabelText('Name')).not.toBeInTheDocument()
    }
  })

  it('opens one row at a time and closes it on a second press', async () => {
    const { user } = await openEditor()

    await user.click(toggle('Push-up'))
    expect(toggle('Push-up')).toHaveAttribute('aria-expanded', 'true')
    expect(field(row('Push-up'), 'Name').value).toBe('Push-up')

    await user.click(toggle('Side plank'))
    expect(toggle('Push-up')).toHaveAttribute('aria-expanded', 'false')
    expect(toggle('Side plank')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByLabelText('Name')).toHaveLength(1)

    await user.click(toggle('Side plank'))
    expect(toggle('Side plank')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
  })

  it('shows no dose summary while the dose is not valid', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Push-up')

    setField(li, 'Sets', '99')
    await user.click(toggle('Push-up'))

    expect(row('Push-up')).not.toHaveTextContent('rest 90 s')
  })
})

describe('plan editor: moving, removing and adding', () => {
  it('marks the edges as unavailable and does nothing there', async () => {
    const { user } = await openEditor()
    const up = screen.getByRole('button', { name: 'Move Push-up up' })
    const down = screen.getByRole('button', { name: 'Move Finisher down' })

    expect(up).toHaveAttribute('aria-disabled', 'true')
    expect(down).toHaveAttribute('aria-disabled', 'true')
    await user.click(up)
    await user.click(down)

    expect(rowNames()).toEqual(ORDER)
  })

  it('moves an exercise and keeps focus on its move button', async () => {
    const { user } = await openEditor()

    await user.click(screen.getByRole('button', { name: 'Move Side plank up' }))

    expect(rowNames()).toEqual(['Push-up', 'Side plank', 'Glute bridge', 'Walk', 'Finisher'])
    expect(screen.getByRole('button', { name: 'Move Side plank up' })).toHaveFocus()
  })

  it('focuses the other move button when the exercise reaches an edge', async () => {
    const { user } = await openEditor()

    await user.click(screen.getByRole('button', { name: 'Move Walk down' }))

    expect(rowNames().at(-1)).toBe('Walk')
    expect(screen.getByRole('button', { name: 'Move Walk up' })).toHaveFocus()
  })

  it('removes an exercise and moves focus to a heading', async () => {
    const { user } = await openEditor()

    await user.click(screen.getByRole('button', { name: 'Remove Side plank' }))

    expect(rowNames()).toEqual(['Push-up', 'Glute bridge', 'Walk', 'Finisher'])
    await waitFor(() => expect(document.activeElement?.tagName).toMatch(/^H[1-6]$/))
  })

  it('keeps the last exercise, saying why', async () => {
    const { user } = await openEditor(planOf(PUSH_UP))
    const remove = screen.getByRole('button', { name: 'Remove Push-up' })

    expect(remove).toHaveAttribute('aria-disabled', 'true')
    expect(remove).toHaveAccessibleDescription(/\S/)
    await user.click(remove)

    expect(rowNames()).toEqual(['Push-up'])
  })

  it('adds an open exercise of 3 sets of 8 to 12, rest 60, and focuses its name', async () => {
    const { user } = await openEditor()
    await user.click(toggle('Push-up'))

    await user.click(screen.getByRole('button', { name: 'Add exercise' }))

    expect(rows()).toHaveLength(ORDER.length + 1)
    const li = row('New exercise')
    expect(toggle('New exercise')).toHaveAttribute('aria-expanded', 'true')
    expect(toggle('Push-up')).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(field(li, 'Name')).toHaveFocus())
    expect(field(li, 'Name').value).toBe('')
    expect(field(li, 'Sets').value).toBe('3')
    expect(field(li, 'Lowest reps').value).toBe('8')
    expect(field(li, 'Highest reps').value).toBe('12')
    expect(field(li, 'Rest (seconds)').value).toBe('60')
  })

  it('saves an added exercise with its own id and no empty optional fields', async () => {
    const { user } = await openEditor(planOf(PUSH_UP))
    await user.click(screen.getByRole('button', { name: 'Add exercise' }))
    await user.type(field(row('New exercise'), 'Name'), 'Lunge')

    await save(user)

    const [first, added] = savedItems()
    expect(first).toStrictEqual(PUSH_UP)
    expect(added!.id).not.toBe('pushup')
    expect(added).toStrictEqual({
      id: added!.id,
      name: 'Lunge',
      dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 },
      cues: [],
    })
  })

  it('refuses a 51st exercise, saying why', async () => {
    const many = Array.from({ length: MAX_ITEMS }, (_, i) => ({
      ...WALK,
      id: `walk-${i}`,
      name: `Walk ${i + 1}`,
    }))
    const { user } = await openEditor(planOf(...many))
    const add = screen.getByRole('button', { name: 'Add exercise' })

    expect(add).toHaveAttribute('aria-disabled', 'true')
    expect(add).toHaveAccessibleDescription(/50/)
    await user.click(add)

    expect(rows()).toHaveLength(MAX_ITEMS)
  })
})

describe('plan editor: swapping', () => {
  it('clears the name, version and cues, keeps the dose and the row, and focuses Name', async () => {
    const { user } = await openEditor()
    await openRow(user, 'Push-up')

    await user.click(screen.getByRole('button', { name: 'Swap for another exercise' }))

    const li = row('New exercise')
    expect(rows()[0]).toBe(li)
    expect(toggle('New exercise')).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(field(li, 'Name')).toHaveFocus())
    expect(field(li, 'Name').value).toBe('')
    expect(field(li, /^Version/).value).toBe('')
    expect(field(li, 'Cues').value).toBe('')
    expect(field(li, 'Sets').value).toBe('3')
    expect(field(li, 'Rest (seconds)').value).toBe('90')
  })

  it('saves the swap under a new id, without the old picture', async () => {
    const { user } = await openEditor()
    await openRow(user, 'Push-up')
    await user.click(screen.getByRole('button', { name: 'Swap for another exercise' }))
    await user.type(field(row('New exercise'), 'Name'), 'Bench press')

    await save(user)

    const [swapped] = savedItems()
    expect(swapped!.id).not.toBe('pushup')
    expect(swapped).toStrictEqual({
      id: swapped!.id,
      name: 'Bench press',
      dose: PUSH_UP.dose,
      cues: [],
    })
  })

  it("keeps a circuit's exercises", async () => {
    const { user } = await openEditor()
    await openRow(user, 'Finisher')
    await user.click(screen.getByRole('button', { name: 'Swap for another exercise' }))
    await user.type(field(row('New exercise'), 'Name'), 'Ladder')

    await save(user)

    const swapped = savedItems().at(-1)!
    expect(swapped.id).not.toBe('finisher')
    expect(swapped.dose).toStrictEqual(FINISHER.dose)
  })
})

const NUMBER_AND_TEXT_FIELDS = [
  'Sets',
  'Lowest reps',
  'Highest reps',
  'Holds',
  'Hold (seconds)',
  'Time (minutes)',
  'Rounds',
  'Work (seconds)',
  'Rest (seconds)',
  'Weight',
  'Effort',
  'Work effort',
  'Rest effort',
] as const

// `values` are what a Time exercise gets on switching; unlisted fields are not asserted.
const TYPES = [
  {
    type: 'Sets and reps',
    fields: ['Sets', 'Lowest reps', 'Highest reps', 'Rest (seconds)', 'Weight'],
    values: { Sets: '3', 'Lowest reps': '8', 'Highest reps': '12', 'Rest (seconds)': '60' },
  },
  {
    type: 'Holds',
    fields: ['Holds', 'Hold (seconds)', 'Rest (seconds)'],
    values: { Holds: '3', 'Hold (seconds)': '30' },
  },
  {
    type: 'Intervals',
    fields: ['Rounds', 'Work (seconds)', 'Rest (seconds)', 'Work effort', 'Rest effort'],
    values: { Rounds: '8', 'Work (seconds)': '30', 'Rest (seconds)': '60' },
  },
  { type: 'Circuit', fields: ['Rounds', 'Rest (seconds)'], values: { Rounds: '3' } },
] as const

function expectOnly(li: HTMLElement, fields: readonly string[]): void {
  for (const label of NUMBER_AND_TEXT_FIELDS) {
    expect({ label, shown: queryField(li, label) !== null }).toEqual({
      label,
      shown: fields.includes(label),
    })
  }
  expect(within(li).getAllByRole('switch', { name: 'Each side' }).length).toBeGreaterThan(0)
}

describe('plan editor: an open row', () => {
  it('offers name, version, type, each side and cues, one cue per line', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Push-up')

    expect(field(li, 'Name').value).toBe('Push-up')
    expect(field(li, /^Version/).value).toBe('Incline push-up')
    expect(within(li).getByRole('combobox', { name: 'Type' })).toHaveTextContent('Sets and reps')
    expect(within(li).getByRole('switch', { name: 'Each side' })).not.toBeChecked()
    expect(field(li, 'Cues').tagName).toBe('TEXTAREA')
    expect(field(li, 'Cues').value).toBe('Brace your core\nElbows at 45°')
    expect(field(li, 'Cues')).toHaveAccessibleDescription(/One per line\./)
  })

  it('shows Time its minutes and effort, filled with 10 minutes when switched to', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Side plank')

    await chooseType(user, within(li).getByRole('combobox', { name: 'Type' }), 'Time')

    expectOnly(li, ['Time (minutes)', 'Effort'])
    expect(field(li, 'Time (minutes)').value).toBe('10')
    expect(within(li).getByRole('switch', { name: 'Each side' })).toBeChecked()
  })

  it.each(TYPES)('shows the fields of $type with defaults', async ({ type, fields, values }) => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Walk')

    await chooseType(user, within(li).getByRole('combobox', { name: 'Type' }), type)

    expectOnly(li, fields)
    for (const [label, value] of Object.entries(values)) {
      expect({ label, value: field(li, label).value }).toEqual({ label, value })
    }
  })

  it('keeps what was typed when the type changes', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Push-up')
    const type = within(li).getByRole('combobox', { name: 'Type' })

    await chooseType(user, type, 'Intervals')
    expect(field(li, 'Rest (seconds)').value).toBe('90')
    await chooseType(user, type, 'Sets and reps')

    expect(field(li, 'Sets').value).toBe('3')
    expect(field(li, 'Lowest reps').value).toBe('5')
    expect(field(li, 'Highest reps').value).toBe('8')
  })
})

describe('plan editor: circuits', () => {
  it("edits each of the circuit's exercises, with no circuit inside a circuit", async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')

    const [burpee, jog] = circuitParts(li)
    expect(circuitParts(li)).toHaveLength(2)
    expect((within(burpee!).getByLabelText('Name') as HTMLInputElement).value).toBe('Burpee')
    expect((within(burpee!).getByLabelText('Cues') as HTMLInputElement).value).toBe('Land softly')
    expect((within(jog!).getByLabelText('Time (minutes)') as HTMLInputElement).value).toBe('1')

    await user.click(within(burpee!).getByRole('combobox', { name: 'Type' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Sets and reps',
      'Holds',
      'Time',
      'Intervals',
    ])
  })

  it('adds and removes exercises and saves them', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')

    await user.click(within(li).getByRole('button', { name: 'Add exercise to circuit' }))
    fireEvent.change(within(circuitParts(li)[2]!).getByLabelText('Name'), {
      target: { value: 'Skater' },
    })
    await user.click(within(li).getByRole('button', { name: 'Remove circuit exercise 1' }))
    expect(circuitParts(li)).toHaveLength(2)
    await save(user)

    const circuit = savedItems().at(-1)!.dose
    if (circuit.kind !== 'circuit') throw new Error('not a circuit')
    expect(circuit.rounds).toBe(3)
    expect(circuit.restSec).toBe(60)
    expect(circuit.parts.map((p) => p.name)).toEqual(['Jog in place', 'Skater'])
    if (FINISHER.dose.kind !== 'circuit') throw new Error('not a circuit')
    expect(circuit.parts[0]).toStrictEqual(FINISHER.dose.parts[1])
    expect(circuit.parts[1]!.id).not.toBe(circuit.parts[0]!.id)
  })

  it('gives a new circuit one exercise to fill in', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Walk')

    await chooseType(user, within(li).getByRole('combobox', { name: 'Type' }), 'Circuit')

    expect(circuitParts(li)).toHaveLength(1)
  })

  it("saves what was typed in a circuit exercise's dose and cues", async () => {
    const { user } = await openEditor()
    const [, jog] = circuitParts(await openRow(user, 'Finisher'))

    fireEvent.change(within(jog!).getByLabelText('Time (minutes)'), { target: { value: '2' } })
    fireEvent.change(within(jog!).getByLabelText('Cues'), { target: { value: 'Stay light' } })
    await save(user)

    const circuit = savedItems().at(-1)!.dose
    if (circuit.kind !== 'circuit') throw new Error('not a circuit')
    expect(circuit.parts[1]).toMatchObject({
      dose: { kind: 'duration', minutes: 2 },
      cues: ['Stay light'],
    })
  })

  it('keeps the last circuit exercise and says why', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')

    await user.click(within(li).getByRole('button', { name: 'Remove circuit exercise 2' }))
    const last = within(li).getByRole('button', { name: 'Remove circuit exercise 1' })
    expect(last).toHaveAttribute('aria-disabled', 'true')
    expect(last).toHaveAccessibleDescription('A circuit needs at least one exercise.')
    await user.click(last)

    expect(circuitParts(li)).toHaveLength(1)
  })

  it('stops at 20 circuit exercises and says why', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')
    const add = within(li).getByRole('button', { name: 'Add exercise to circuit' })

    for (let count = 2; count < 20; count += 1) fireEvent.click(add)
    expect(circuitParts(li)).toHaveLength(20)
    expect(add).toHaveAttribute('aria-disabled', 'true')
    expect(add).toHaveAccessibleDescription('A circuit can have at most 20 exercises.')
    fireEvent.click(add)

    expect(circuitParts(li)).toHaveLength(20)
  })

  it('leaves out the rest of a circuit whose rest is empty', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')

    setField(li, 'Rest (seconds)', '')
    await save(user)

    expect(savedItems().at(-1)!.dose).not.toHaveProperty('restSec')
  })
})

describe('plan editor: saving', () => {
  it('shows Save plan and Cancel in the bar, with what saving changes', async () => {
    await openEditor()

    expect(within(bar()).getByRole('button', { name: 'Save plan' })).toBeInTheDocument()
    expect(within(bar()).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(within(bar()).getByText('This changes this session only.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start session' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save check-in' })).not.toBeInTheDocument()
  })

  it('sends the event, the plan it started from and the changed plan, then closes', async () => {
    const { user } = await openEditor()
    setField(await openRow(user, 'Push-up'), 'Sets', '4')

    await save(user)

    const sent = payload()
    expect(sent.eventId).toBe(EVENT_ID)
    expect(sent.base).toStrictEqual(PLAN)
    const items = savedItems()
    expect(items[0]).toStrictEqual({ ...PUSH_UP, dose: { ...PUSH_UP.dose, sets: 4 } })
    expect(items.slice(1)).toStrictEqual([UNTIDY, PLANK, WALK, FINISHER])
    await expectClosed()
    await waitFor(() =>
      expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('Plan saved'),
    )
  })

  it('sends the new order and leaves out removed exercises', async () => {
    const { user } = await openEditor()
    await user.click(screen.getByRole('button', { name: 'Move Walk up' }))
    await user.click(screen.getByRole('button', { name: 'Remove Glute bridge' }))

    await save(user)

    expect(savedItems()).toStrictEqual([PUSH_UP, WALK, PLANK, FINISHER])
  })

  it('tidies the text of a changed exercise and leaves its untouched dose as stored', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Glute bridge')
    setField(li, 'Name', '  Hip thrust  ')
    setField(li, 'Cues', '  Chin down  \n\n   \nPause at the top\n')

    await save(user)

    expect(savedItems()[1]).toStrictEqual({
      id: 'untidy',
      name: 'Hip thrust',
      // Nobody touched the dose, so it goes back as it was stored.
      dose: UNTIDY.dose,
      cues: ['Chin down', 'Pause at the top'],
    })
  })

  it('sends a typed weight and each side, and no emptied version', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Push-up')
    setField(li, /^Version/, '   ')
    setField(li, 'Weight', '  10 kg ')
    await user.click(within(li).getByRole('switch', { name: 'Each side' }))

    await save(user)

    const saved = savedItems()[0]!
    expect(saved).not.toHaveProperty('variant')
    expect(saved.diagram).toStrictEqual(PUSH_UP.diagram)
    expect(saved.dose).toStrictEqual({ ...PUSH_UP.dose, weight: '10 kg', perSide: true })
  })

  it('allows decimal minutes', async () => {
    const { user } = await openEditor()
    setField(await openRow(user, 'Walk'), 'Time (minutes)', '1.5')

    await save(user)

    expect(savedItems()[3]!.dose).toStrictEqual({ kind: 'duration', minutes: 1.5 })
  })

  it('just closes when nothing changed', async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Push-up')
    setField(li, 'Sets', '4')
    setField(li, 'Sets', '3')

    await save(user)

    await expectClosed()
    expect(saveSessionPlan).not.toHaveBeenCalled()
  })

  it('drops everything typed on Cancel', async () => {
    const { user } = await openEditor()
    setField(await openRow(user, 'Push-up'), 'Name', 'Dip')
    await user.click(screen.getByRole('button', { name: 'Remove Walk' }))

    await user.click(within(bar()).getByRole('button', { name: 'Cancel' }))

    await expectClosed()
    expect(saveSessionPlan).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Edit plan' }))
    expect(rowNames()).toEqual(ORDER)
  })

  it('reads Saving… and ignores a second press while the save runs', async () => {
    let answer: (value: unknown) => void = () => {}
    saveSessionPlan.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const { user } = await openEditor()
    setField(await openRow(user, 'Push-up'), 'Sets', '4')

    await save(user)

    const saving = within(bar()).getByRole('button', { name: 'Saving…' })
    expect(saving).toHaveAttribute('aria-disabled', 'true')
    await user.click(saving)
    expect(saveSessionPlan).toHaveBeenCalledTimes(1)

    await act(async () => answer({ data: { success: true } }))
    await expectClosed()
  })

  it.each([
    [
      'a refusal',
      () => saveSessionPlan.mockResolvedValueOnce({ error: 'Not today.' }),
      /Not today/,
    ],
    [
      'a stale plan',
      () => saveSessionPlan.mockResolvedValueOnce({ error: STALE_MESSAGE }),
      new RegExp('This plan changed while you were editing'),
    ],
    [
      'a refused input, where saving it unchanged again would not help',
      () =>
        saveSessionPlan.mockResolvedValueOnce({
          error: { formErrors: [], fieldErrors: { plan: ['Too big'] } },
        }),
      /^This plan can't be saved as it is\. Check what you changed\.$/,
    ],
    [
      'a call turned away because the person was signed out',
      () => saveSessionPlan.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE)),
      /^Could not save the plan\. Try again\.$/,
    ],
  ])('keeps everything typed after %s, and saves on a retry', async (_case, fail, message) => {
    fail()
    const { user } = await openEditor()
    setField(await openRow(user, 'Push-up'), 'Name', 'Dip')

    await save(user)

    await waitFor(() => expect(within(bar()).getByRole('alert')).toHaveTextContent(message))
    expect(field(row('Dip'), 'Name').value).toBe('Dip')
    expect(within(bar()).getByRole('button', { name: 'Save plan' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )

    await save(user)
    await expectClosed()
    expect(saveSessionPlan).toHaveBeenCalledTimes(2)
  })

  it.each([['no answer came', () => Promise.reject(new Error('Failed to fetch'))]])(
    'asks for a reload and sends nothing more when %s',
    async (_case, fail) => {
      saveSessionPlan.mockImplementationOnce(fail)
      const { user } = await openEditor()
      setField(await openRow(user, 'Push-up'), 'Name', 'Dip')

      await save(user)

      await waitFor(() => expect(within(bar()).getByRole('alert')).toHaveTextContent(UNSURE_SAVE))
      expect(within(bar()).getByRole('button', { name: 'Reload' })).toBeInTheDocument()
      expect(field(row('Dip'), 'Name').value).toBe('Dip')
      const saveButton = within(bar()).getByRole('button', { name: 'Save plan' })
      expect(saveButton).toHaveAttribute('aria-disabled', 'true')
      await save(user)
      saveButton.focus()
      await user.keyboard('{Enter}')
      expect(saveSessionPlan).toHaveBeenCalledTimes(1)

      // Another edit does not bring Save back, nor does opening the editor again.
      setField(row('Dip'), 'Name', 'Ring dip')
      expect(within(bar()).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
      await user.click(within(bar()).getByRole('button', { name: 'Cancel' }))
      await user.click(screen.getByRole('button', { name: 'Edit plan' }))

      expect(within(bar()).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
      expect(within(bar()).getByRole('button', { name: 'Save plan' })).toHaveAttribute(
        'aria-disabled',
        'true',
      )
      await save(user)
      expect(saveSessionPlan).toHaveBeenCalledTimes(1)
    },
  )

  it('sends the plan editing started from, even after the page refreshed it', async () => {
    const { user, rerender } = await openEditor()
    setField(await openRow(user, 'Push-up'), 'Sets', '4')

    rerender(planOf(PUSH_UP, WALK))
    await save(user)

    expect(payload().base).toStrictEqual(PLAN)
  })
})

describe('plan editor: problems', () => {
  it('opens the row and focuses an empty name', async () => {
    const { user } = await openEditor()
    await user.click(screen.getByRole('button', { name: 'Add exercise' }))
    await user.click(toggle('Push-up'))

    await save(user)

    expect(toggle('New exercise')).toHaveAttribute('aria-expanded', 'true')
    await expectProblem(() => field(row('New exercise'), 'Name'), 'Give the exercise a name.')
  })

  it.each([
    ['Sets', '99', 'Sets must be a whole number from 1 to 20.'],
    ['Sets', '2.5', 'Sets must be a whole number from 1 to 20.'],
    ['Sets', '', 'Sets must be a whole number from 1 to 20.'],
    ['Highest reps', '4', 'The highest reps must be at least the lowest.'],
    ['Cues', `Fine\n${'x'.repeat(201)}`, 'Each cue can be at most 200 characters.'],
  ])('focuses %s set to "%s"', async (label, value, message) => {
    const { user } = await openEditor()
    setField(await openRow(user, 'Push-up'), label, value)
    await user.click(toggle('Push-up'))

    await save(user)

    expect(toggle('Push-up')).toHaveAttribute('aria-expanded', 'true')
    await expectProblem(() => field(row('Push-up'), label), message)
  })

  it('reports the first problem in list order', async () => {
    const { user } = await openEditor()
    setField(await openRow(user, 'Walk'), 'Time (minutes)', '0')
    setField(await openRow(user, 'Push-up'), 'Sets', '0')
    await openRow(user, 'Walk')

    await save(user)

    await expectProblem(() => field(row('Push-up'), 'Sets'), null)
    expect(toggle('Walk')).toHaveAttribute('aria-expanded', 'false')
  })

  it("focuses a circuit exercise's own field", async () => {
    const { user } = await openEditor()
    const li = await openRow(user, 'Finisher')
    fireEvent.change(within(circuitParts(li)[1]!).getByLabelText('Name'), {
      target: { value: '  ' },
    })
    await user.click(toggle('Finisher'))

    await save(user)

    await expectProblem(
      () => within(circuitParts(row('Finisher'))[1]!).getByLabelText('Name'),
      null,
    )
  })
})

describe('plan editor: a two-route plan', () => {
  it('names the route being edited and hides the chooser', async () => {
    const user = userEvent.setup()
    render(view(TWO_ROUTES))
    await user.click(screen.getByRole('radio', { name: 'Weights' }))

    await user.click(screen.getByRole('button', { name: 'Edit plan' }))

    expect(screen.getByText('Editing Weights')).toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: 'Route' })).not.toBeInTheDocument()
    expect(rowNames()).toEqual(['Walk', 'Side plank'])
  })

  it('changes only that route', async () => {
    const user = userEvent.setup()
    render(view(TWO_ROUTES))
    await user.click(screen.getByRole('radio', { name: 'Weights' }))
    await user.click(screen.getByRole('button', { name: 'Edit plan' }))
    await user.click(screen.getByRole('button', { name: 'Remove Walk' }))

    await save(user)

    expect(payload().base).toStrictEqual(TWO_ROUTES)
    expect(payload().plan).toStrictEqual({
      routes: [TWO_ROUTES.routes[0], { id: 'wt', name: 'Weights', items: [PLANK] }],
    })
  })
})
