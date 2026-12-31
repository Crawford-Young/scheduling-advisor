import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeCheckInResults, type CheckInItemChange } from '@/lib/check-in-merge'
import type { SavedCheckIn } from '@/lib/check-in-draft'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { CHECK_IN_SAVE_FAILED } from '@/lib/refusals'
import type {
  CheckInResult,
  CheckInResults,
  SessionItem,
  SessionPlan,
} from '@/lib/schemas/session-plan'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { SessionPlanView } from './session-plan-view'

// Orders of taps, saves and refreshes, with another page saving in between. The
// save runs the real merge over `stored`, which stands for the database row.

vi.mock('@/server/actions/session-plan', () => ({ saveSessionPlan: vi.fn() }))
vi.mock('@/server/actions/check-ins', () => ({ saveCheckInChanges: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ startSessionWalk: vi.fn() }))
vi.mock('@/server/actions/check-in-measures', () => ({ logCheckInMeasures: vi.fn() }))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const START_AT = new Date(2026, 10, 30, 17, 15).toISOString()
const NOTE = 'Note (optional)'

type SaveAnswer = Awaited<ReturnType<typeof saveCheckInChanges>>
interface Sent {
  readonly routeId: string
  readonly routeChanged: boolean
  readonly results: CheckInResults
  readonly changed: readonly CheckInItemChange[]
}

const lift = (id: string, name: string, sets: number): SessionItem => ({
  id,
  name,
  dose: { kind: 'sets', sets, repsMin: 10, repsMax: 10, restSec: 60 },
  cues: [],
})
const planOf = (sets: number): SessionPlan => ({
  routes: [{ id: 'r', name: 'Gym', items: [lift('a', 'Row', sets), lift('b', 'Press', sets)] }],
})
const TWO_ROUTES: SessionPlan = {
  routes: [
    { id: 'r', name: 'Gym', items: [lift('a', 'Row', 1)] },
    { id: 'q', name: 'Home', items: [lift('b', 'Press', 1)] },
  ],
}
const done = (itemId: string, reps: number[] = [10, 10], note?: string): CheckInResult => ({
  itemId,
  status: 'done',
  actual: { kind: 'sets', reps },
  ...(note !== undefined && { note }),
})
const partly = (itemId: string, reps: number[]): CheckInResult => ({
  ...done(itemId, reps),
  status: 'partial',
})
const skipped = (itemId: string): CheckInResult => ({ itemId, status: 'skipped' })

let plan: SessionPlan
let stored: SavedCheckIn | null
let clock: number

/** Any page's write: the row, a moment later than the last. */
function store(results: CheckInResults, routeId = 'r'): void {
  clock += 1
  stored = { routeId, results, updatedAt: new Date(clock).toISOString() }
}

function serve(input: unknown): SaveAnswer {
  const { routeId, results, changed } = input as Sent
  const route = plan.routes.find(({ id }) => id === routeId)!
  const kept = stored?.routeId === routeId ? stored.results : []
  store(mergeCheckInResults(route, results, kept, changed), routeId)
  return { data: { savedAt: stored!.updatedAt, results: stored!.results } }
}

/** Holds the next save until the returned function is called. */
function holdTheSave(): () => Promise<void> {
  let land: () => void = () => {}
  vi.mocked(saveCheckInChanges).mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        land = () => resolve(serve(input))
      }),
  )
  return () => act(async () => land())
}

function open(): { readonly refresh: (checkIn?: SavedCheckIn | null) => void } {
  const page = (checkIn: SavedCheckIn | null) => (
    <SessionPlanView
      eventId={EVENT_ID}
      title="Strength"
      startAt={START_AT}
      plan={plan}
      checkIn={checkIn}
      canCheckIn
      durationMin={30}
    />
  )
  const { rerender } = render(page(stored))
  return { refresh: (checkIn = stored) => rerender(page(checkIn)) }
}

const answers = (name: string) =>
  within(screen.getByRole('radiogroup', { name: `Result, ${name}` })).getAllByRole('radio')
const tap = (name: string, answer: string): void => {
  fireEvent.click(answers(name).find((radio) => radio.textContent === answer)!)
}
const shown = (name: string): string | null =>
  answers(name).find((radio) => radio.getAttribute('aria-checked') === 'true')?.textContent ?? null
function field(name: string, label: string): HTMLInputElement {
  const details = screen.getByRole('button', { name: `Details, ${name}` })
  if (details.getAttribute('aria-expanded') === 'false') fireEvent.click(details)
  return within(screen.getByRole('group', { name: `Details, ${name}` })).getByLabelText(label)
}
const type = (name: string, label: string, value: string): void => {
  fireEvent.change(field(name, label), { target: { value } })
}
const sets = (name: string): string[] => [1, 2].map((n) => field(name, `Set ${n}`).value)
const save = (): Promise<void> =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
  })
const status = (): string | null => screen.getByText(/^(Saved\.|Not saved yet\.)$/).textContent
const sent = (): Sent => vi.mocked(saveCheckInChanges).mock.lastCall![0] as Sent

beforeEach(() => {
  clock = Date.UTC(2026, 10, 30, 18)
  plan = planOf(2)
  store([done('a'), done('b')])
  vi.mocked(logCheckInMeasures).mockReset()
  vi.mocked(saveCheckInChanges).mockReset()
  vi.mocked(saveCheckInChanges).mockImplementation(async (input) => serve(input))
})

describe('a save with no clear answer', () => {
  const alertText = (): string | null => screen.getByRole('alert').textContent
  const saveButton = (): HTMLElement => screen.getByRole('button', { name: 'Save check-in' })

  it.each([
    ['the call failed', () => Promise.reject(new Error('network'))],
    ['a step failed after the write', () => Promise.resolve({ error: CHECK_IN_SAVE_FAILED })],
  ])('sends nothing more, and keeps what was typed: %s', async (_label, end) => {
    vi.mocked(saveCheckInChanges).mockImplementationOnce(async (input) => {
      serve(input)
      return end()
    })
    const { refresh } = open()
    tap('Row', 'Partly')
    type('Row', 'Set 1', '99')
    type('Row', NOTE, 'Slow')
    await save()
    expect(alertText()).toContain(UNSURE_SAVE)
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.queryByText(/^(Saved\.|Not saved yet\.)$/)).not.toBeInTheDocument()
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')

    // Neither a page read, an edit nor another route brings Save back.
    store([done('a', [6, 6], 'Theirs'), skipped('b')])
    refresh()
    expect([shown('Row'), sets('Row'), field('Row', NOTE).value]).toEqual([
      'Partly',
      ['99', '10'],
      'Slow',
    ])
    expect(shown('Press')).toBe('Done')
    tap('Press', 'Skipped')
    await save()
    expect(saveCheckInChanges).toHaveBeenCalledOnce()
    expect(logCheckInMeasures).not.toHaveBeenCalled()
    expect([shown('Press'), alertText()]).toEqual(['Skipped', expect.stringContaining(UNSURE_SAVE)])
  })

  it('stays so on another route', async () => {
    plan = TWO_ROUTES
    store([done('a', [10])])
    vi.mocked(saveCheckInChanges).mockRejectedValueOnce(new Error('network'))
    open()
    fireEvent.click(screen.getByRole('radio', { name: 'Home' }))
    tap('Press', 'Done')
    await save()
    fireEvent.click(screen.getByRole('radio', { name: 'Gym' }))
    await save()
    expect(alertText()).toContain(UNSURE_SAVE)
    expect(saveCheckInChanges).toHaveBeenCalledOnce()
  })
})

describe('a refused save', () => {
  it.each([
    ['a limit', () => Promise.resolve({ error: 'Too many requests' }), 'Too many requests'],
    ['signed out', () => Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE)), 'Could not save'],
  ])('can be sent again with all that is not stored: %s', async (_label, end, message) => {
    vi.mocked(saveCheckInChanges).mockImplementationOnce(end)
    open()
    tap('Row', 'Partly')
    await save()
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    type('Press', NOTE, 'Slow')
    await save()
    expect(sent().changed).toEqual([
      { itemId: 'a', fields: ['status'] },
      { itemId: 'b', fields: ['note'] },
    ])
    expect(status()).toBe('Saved.')
  })

  it('leaves out what was not changed here when a page read came meanwhile', async () => {
    let refuse: () => void = () => {}
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = () => resolve({ error: 'Too many requests' })
      }),
    )
    const { refresh } = open()
    tap('Row', 'Partly')
    await save()
    store([done('a'), done('b', [8, 8])])
    refresh()
    await act(async () => refuse())
    expect(sets('Press')).toEqual(['8', '8'])
    store([done('a'), done('b', [7, 7])])
    await save()
    expect(sent().changed).toEqual([{ itemId: 'a', fields: ['status'] }])
    expect(stored!.results).toEqual([partly('a', [10, 10]), done('b', [7, 7])])
  })
})

describe('a change ends once it is stored', () => {
  it('as a page read shows it, so a newer value stays', async () => {
    const { refresh } = open()
    tap('Row', 'Partly')
    type('Row', NOTE, 'Slow')
    store([{ ...partly('a', [10, 10]), note: 'Slow' }, done('b')])
    refresh()
    store([done('a', [8, 7], 'Fast'), done('b')])
    refresh()
    expect([shown('Row'), field('Row', NOTE).value, status()]).toEqual(['Done', 'Fast', 'Saved.'])
    type('Press', NOTE, 'Easy')
    await save()
    expect(sent().changed).toEqual([{ itemId: 'b', fields: ['note'] }])
  })

  it('and one put back after an answered save is a change again', async () => {
    open()
    type('Row', 'Set 1', '99')
    await save()
    type('Row', 'Set 1', '10')
    expect(status()).toBe('Not saved yet.')
    await save()
    expect(sent().changed).toEqual([{ itemId: 'a', fields: ['value0'] }])
    expect(stored!.results[0]).toEqual(done('a'))
  })
})

describe('the same value typed another way', () => {
  it('is no change for a number, and stays as typed', () => {
    open()
    type('Row', 'Set 1', '010')
    expect([sets('Row')[0], status()]).toEqual(['010', 'Saved.'])
    type('Row', 'Set 1', '')
    expect(status()).toBe('Not saved yet.')
  })

  it('keeps a space typed after a stored note', () => {
    store([done('a', [10, 10], 'Slow'), done('b')])
    open()
    type('Row', NOTE, 'Slow ')
    expect([field('Row', NOTE).value, status()]).toEqual(['Slow ', 'Saved.'])
  })
})

describe('a tap is compared with what is stored as last read', () => {
  const NEWER = [partly('a', [6, 6]), done('b')]

  it('sends the first answer again when a refresh came between two taps', async () => {
    const { refresh } = open()
    tap('Row', 'Skipped')
    store(NEWER)
    refresh()
    tap('Row', 'Done')
    expect(status()).toBe('Not saved yet.')
    await save()
    expect(sent().changed).toEqual([{ itemId: 'a', fields: ['status'] }])
    expect(stored!.results[0]).toEqual(done('a', [6, 6]))
  })

  it('sends nothing when the refresh comes after both taps, and shows what is stored', async () => {
    const { refresh } = open()
    tap('Row', 'Skipped')
    tap('Row', 'Done')
    store(NEWER)
    refresh()
    expect([shown('Row'), sets('Row'), status()]).toEqual(['Partly', ['6', '6'], 'Saved.'])
    await save()
    expect(sent().changed).toEqual([])
    expect(stored!.results).toEqual(NEWER)
  })

  it('has nothing left to send once a refresh brings the same answer', () => {
    const { refresh } = open()
    tap('Row', 'Partly')
    expect(status()).toBe('Not saved yet.')
    store([partly('a', [10, 10]), done('b')])
    refresh()
    expect(status()).toBe('Saved.')
  })

  it('does so for another item after a save', async () => {
    const { refresh } = open()
    tap('Row', 'Partly')
    await save()
    tap('Press', 'Skipped')
    store([stored!.results[0]!, partly('b', [6, 6])])
    refresh()
    tap('Press', 'Done')
    await save()
    expect(sent().changed).toEqual([{ itemId: 'b', fields: ['status'] }])
    expect(stored!.results[1]).toEqual(done('b', [6, 6]))
  })

  it('names, on Skip session, each item not stored as skipped', async () => {
    store([skipped('a'), done('b')])
    const { refresh } = open()
    store([done('a', [8, 7]), done('b')])
    refresh()
    fireEvent.click(screen.getByRole('button', { name: 'Skip session' }))
    await save()
    expect(sent().changed.map(({ itemId }) => itemId)).toEqual(['a', 'b'])
    expect(stored!.results).toEqual([skipped('a'), skipped('b')])
  })

  it('leaves an item read as skipped out of Skip session, and shows it as stored', async () => {
    store([skipped('a'), done('b')])
    open()
    store([done('a', [8, 7]), done('b')])
    fireEvent.click(screen.getByRole('button', { name: 'Skip session' }))
    await save()
    expect(sent().changed).toEqual([{ itemId: 'b', fields: ['status'] }])
    expect([shown('Row'), sets('Row'), shown('Press')]).toEqual(['Done', ['8', '7'], 'Skipped'])
  })

  it('follows a route saved elsewhere until one is chosen here', async () => {
    plan = TWO_ROUTES
    stored = null
    const { refresh } = open()
    store([done('b', [10])], 'q')
    refresh()
    expect(screen.getByRole('radio', { name: 'Home' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: 'Gym' }))
    tap('Row', 'Done')
    await save()
    expect(sent()).toMatchObject({ routeId: 'r', routeChanged: true })
  })

  it('follows the stored route again once the chosen one is stored', () => {
    plan = TWO_ROUTES
    store([done('a', [10])])
    const { refresh } = open()
    fireEvent.click(screen.getByRole('radio', { name: 'Home' }))
    store([done('b', [10])], 'q')
    refresh()
    expect(status()).toBe('Saved.')
    store([done('a', [10])])
    refresh()
    expect(screen.getByRole('radio', { name: 'Gym' })).toHaveAttribute('aria-checked', 'true')
    expect(status()).toBe('Saved.')
  })
})

describe('after an answered save', () => {
  it('shows the answer over older props, then follows newer ones', async () => {
    const before = stored
    const { refresh } = open()
    tap('Row', 'Partly')
    await save()
    // A refresh that read the row before the save.
    refresh(before)
    expect([shown('Row'), status()]).toEqual(['Partly', 'Saved.'])
    store([done('a', [8, 7]), skipped('b')])
    refresh()
    expect([shown('Row'), sets('Row'), shown('Press')]).toEqual(['Done', ['8', '7'], 'Skipped'])
    expect(status()).toBe('Saved.')
  })

  it('shows the plan’s number for a set added elsewhere', async () => {
    const { refresh } = open()
    tap('Row', 'Partly')
    await save()
    plan = planOf(3)
    refresh()
    expect(field('Press', 'Set 3').value).toBe('10')
    expect(status()).toBe('Not saved yet.')
  })

  it('shows the answer when an item is tapped away and back', async () => {
    open()
    tap('Row', 'Partly')
    await save()
    const after = stored
    tap('Row', 'Done')
    tap('Row', 'Partly')
    expect(status()).toBe('Saved.')
    await save()
    expect(sent().changed).toEqual([])
    expect(stored!.results).toEqual(after!.results)
  })
})

describe('a change made while a save is in the air', () => {
  it('stays to be saved, also when it puts back what was stored before', async () => {
    const land = holdTheSave()
    open()
    tap('Row', 'Skipped')
    type('Press', NOTE, 'Slow')
    await save()
    tap('Row', 'Done')
    type('Press', NOTE, '')
    await land()
    expect([shown('Row'), field('Press', NOTE).value, status()]).toEqual([
      'Done',
      '',
      'Not saved yet.',
    ])
    await save()
    expect(sent().changed).toEqual([
      { itemId: 'a', fields: ['status'] },
      { itemId: 'b', fields: ['note'] },
    ])
    expect(stored!.results.map((result) => [result.status, result.note])).toEqual([
      ['done', undefined],
      ['done', undefined],
    ])
  })

  it('is nothing to save when it ends as it was sent', async () => {
    const land = holdTheSave()
    open()
    tap('Row', 'Skipped')
    await save()
    tap('Row', 'Done')
    tap('Row', 'Skipped')
    await land()
    expect([shown('Row'), status()]).toEqual(['Skipped', 'Saved.'])
    await save()
    expect(sent().changed).toEqual([])
  })

  it('is counted from the answer once it landed', async () => {
    const land = holdTheSave()
    open()
    tap('Row', 'Skipped')
    await save()
    tap('Row', 'Partly')
    await land()
    tap('Row', 'Skipped')
    expect(status()).toBe('Saved.')
  })

  it('stays when it is on an item the save did not name', async () => {
    const land = holdTheSave()
    open()
    tap('Row', 'Partly')
    await save()
    tap('Press', 'Skipped')
    await land()
    expect([shown('Press'), status()]).toEqual(['Skipped', 'Not saved yet.'])
  })

  it('stays when it is another route, which then counts as chosen', async () => {
    plan = TWO_ROUTES
    store([done('a', [10])])
    const land = holdTheSave()
    open()
    fireEvent.click(screen.getByRole('radio', { name: 'Home' }))
    tap('Press', 'Done')
    await save()
    fireEvent.click(screen.getByRole('radio', { name: 'Gym' }))
    await land()
    expect(screen.getByRole('radio', { name: 'Gym' })).toHaveAttribute('aria-checked', 'true')
    tap('Row', 'Done')
    await save()
    expect(sent()).toMatchObject({ routeId: 'r', routeChanged: true })
  })
})

describe('numbers under a skip', () => {
  it('are not sent when an item goes back to Skipped, nor laid over newer ones', async () => {
    store([skipped('a'), done('b')])
    open()
    tap('Row', 'Done')
    type('Row', 'Set 1', '12')
    tap('Row', 'Skipped')
    expect(status()).toBe('Saved.')
    store([done('a', [8, 7]), done('b')])
    await save()
    expect(sent().changed).toEqual([])
    expect(stored!.results[0]).toEqual(done('a', [8, 7]))
    expect([shown('Row'), sets('Row'), status()]).toEqual(['Done', ['8', '7'], 'Saved.'])
  })

  it('stay at hand after the skip is saved, and count as changed', async () => {
    open()
    type('Row', 'Set 1', '12')
    tap('Row', 'Skipped')
    await save()
    expect(sent().changed).toEqual([{ itemId: 'a', fields: ['status'] }])
    expect(status()).toBe('Saved.')
    store([done('a', [8, 7]), stored!.results[1]!])
    tap('Row', 'Done')
    expect(sets('Row')).toEqual(['12', '10'])
    await save()
    expect(sent().changed).toEqual([{ itemId: 'a', fields: ['status', 'value0'] }])
    expect(stored!.results[0]).toEqual(done('a', [12, 7]))
    expect(sets('Row')).toEqual(['12', '7'])
  })
})
