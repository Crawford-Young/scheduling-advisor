import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayAnswer, DayReflectionEvent } from '@/lib/day-check-in'
import type { DayRating } from '@/lib/day-rating'
import { checkInMeasureFields, type CheckInMeasureField } from '@/lib/goals/check-in-measures'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { DAY_EVENTS_OPEN_STORAGE_KEY } from '@/hooks/use-day-events-open'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { setDayRating } from '@/server/actions/day-ratings'
import { startReflectionChat } from '@/server/actions/day-reflection'
import { DayCheckIn } from './day-check-in'

// The day check-in card against what the page last read: every order of edits,
// saves and reads, and for each what the card shows, says and sends.

const refreshMock = vi.hoisted(() => vi.fn())
const saveMock = vi.hoisted(() => vi.fn())
const logMeasuresMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}))
vi.mock('@/server/actions/day-reflection', () => ({
  saveDayCheckInChanges: (input: unknown) => saveMock(input),
  startReflectionChat: vi.fn(),
}))
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: vi.fn(),
  clearDayRating: vi.fn(),
}))
vi.mock('@/server/actions/check-in-measures', () => ({
  logCheckInMeasures: (input: unknown) => logMeasuresMock(input),
}))

const WALK_ID = '11111111-1111-4111-8111-111111111111'
const PAGES_ID = '55555555-5555-4555-8555-555555555555'
const SAVED = { data: { savedAt: '2026-12-07T20:00:00.000Z' } }
const NOTHING_NEW = 'Nothing new to save.'

const WALK: DayReflectionEvent = {
  id: WALK_ID,
  title: 'Walk',
  timeLabel: '8:00 AM',
  answer: 'did',
  note: 'Slow',
  checkedIn: true,
  sessionCheckIn: false,
}

type Stored = Partial<Pick<DayReflectionEvent, 'answer' | 'note'>>

/** The card as one read of the page gives it: every read is a new object. */
function day(
  stored: Stored | null = {},
  pages?: number | null,
): React.ReactElement<React.ComponentProps<typeof DayCheckIn>> {
  const events = stored === null ? [] : [{ ...WALK, ...stored }]
  return (
    <DayCheckIn
      reflection={{
        dayLabel: 'Monday, December 7',
        date: '2026-12-07',
        rating: null,
        events,
      }}
      canTalkToCy={false}
      {...(pages === undefined ? {} : { measureFields: { [WALK_ID]: pagesField(pages) } })}
    />
  )
}

function pagesField(saved: number | null): readonly CheckInMeasureField[] {
  return checkInMeasureFields(
    [{ id: PAGES_ID, name: 'Pages read', dimension: 'count', freeUnit: 'pages', saved }],
    DEFAULT_UNIT_PREFS,
  )
}

function radio(answer: DayAnswer): HTMLElement {
  const group = screen.getByRole('radiogroup', { name: 'Did you do it? Walk' })
  return within(group).getByRole('radio', { name: answer === 'did' ? 'Did' : "Didn't" })
}

function shownAnswer(): DayAnswer | null {
  if (radio('did').getAttribute('aria-checked') === 'true') return 'did'
  return radio('didnt').getAttribute('aria-checked') === 'true' ? 'didnt' : null
}

function noteBox(): HTMLElement {
  if (screen.queryByLabelText('Note, Walk') === null) {
    fireEvent.click(screen.getByRole('button', { name: /note, Walk$/ }))
  }
  return screen.getByLabelText('Note, Walk')
}

function pagesBox(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Pages read (pages), Walk' })
}

function type(box: HTMLElement, value: string): void {
  fireEvent.change(box, { target: { value } })
}

async function press(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
  })
}

function status(): string {
  return screen.getByText(/^(Saved\.|Not saved yet\.|Saving…)$/).textContent!
}

function alertText(): string {
  return screen.getByRole('alert').textContent!
}

/** A save held open: `land` answers it. */
function holdSave(): (result: unknown) => Promise<void> {
  let resolveSave: (value: unknown) => void = () => {}
  saveMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
  return async (result) => {
    await act(async () => resolveSave(result))
  }
}

beforeEach(() => {
  window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
  saveMock.mockReset().mockResolvedValue(SAVED)
  logMeasuresMock.mockReset().mockResolvedValue({ data: { saved: 1 } })
  refreshMock.mockReset()
})

type Step =
  | { readonly tap: DayAnswer }
  | { readonly type: string }
  | { readonly read: Stored }
  | 'save'
  | 'land'

interface Sequence {
  readonly name: string
  readonly start?: Stored
  readonly steps: readonly Step[]
  /** What the row shows after the steps. */
  readonly shows: Stored
  /** What the next save sends, or null: the card then says there is nothing new. */
  readonly sends: Stored | null
}

const tap = (answer: DayAnswer): Step => ({ tap: answer })
const typed = (text: string): Step => ({ type: text })
const read = (stored: Stored): Step => ({ read: stored })

async function play({ start = {}, steps }: Sequence): Promise<void> {
  const { rerender } = render(day(start))
  let land: ReturnType<typeof holdSave> = async () => {}
  for (const step of steps) {
    if (step === 'save') {
      land = holdSave()
      await press()
    } else if (step === 'land') {
      await land(SAVED)
    } else if ('tap' in step) {
      fireEvent.click(radio(step.tap))
    } else if ('type' in step) {
      type(noteBox(), step.type)
    } else {
      rerender(day({ ...start, ...step.read }))
    }
  }
}

async function check(sequence: Sequence): Promise<void> {
  await play(sequence)
  if (sequence.shows.answer !== undefined) expect(shownAnswer()).toBe(sequence.shows.answer)
  if (sequence.shows.note !== undefined) expect(noteBox()).toHaveValue(sequence.shows.note)
  expect(status()).toBe(sequence.sends === null ? 'Saved.' : 'Not saved yet.')
  saveMock.mockClear()
  await press()
  if (sequence.sends === null) {
    expect(saveMock).not.toHaveBeenCalled()
    expect(alertText()).toBe(NOTHING_NEW)
  } else {
    expect(saveMock.mock.calls).toEqual([[{ entries: [{ eventId: WALK_ID, ...sequence.sends }] }]])
    expect(alertText()).toBe('')
    expect(status()).toBe('Saved.')
  }
}

// Every row starts from Did stored. From "in flight" on, Didn't was saved here.
const savedDidnt = [tap('didnt'), 'save'] as const
const did: Stored = { answer: 'did' }
const didnt: Stored = { answer: 'didnt' }

const ANSWERS: readonly Sequence[] = [
  // Before a save.
  { name: 'before / untouched / same', steps: [read(did)], shows: did, sends: null },
  { name: 'before / untouched / elsewhere', steps: [read(didnt)], shows: didnt, sends: null },
  {
    name: 'before / touched / same',
    steps: [tap('didnt'), read(did)],
    shows: didnt,
    sends: didnt,
  },
  {
    name: 'before / touched / elsewhere, to another answer',
    start: { answer: null, note: '' },
    steps: [tap('did'), read(didnt)],
    shows: did,
    sends: did,
  },
  {
    name: 'before / touched / elsewhere, to the same answer',
    steps: [tap('didnt'), read(didnt)],
    shows: didnt,
    sends: null,
  },
  {
    name: 'before / touched / elsewhere, to the same answer and back',
    steps: [tap('didnt'), read(didnt), read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'before / restored / same',
    steps: [tap('didnt'), tap('did'), read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'before / restored / elsewhere since',
    steps: [tap('didnt'), tap('did'), read(didnt)],
    shows: didnt,
    sends: null,
  },
  {
    name: 'before / tapped back / elsewhere between the taps',
    steps: [tap('didnt'), read(didnt), tap('did')],
    shows: did,
    sends: did,
  },
  // While the save is in flight.
  {
    name: 'in flight / untouched / same',
    steps: [...savedDidnt, 'land', read(didnt)],
    shows: didnt,
    sends: null,
  },
  {
    name: 'in flight / untouched / an earlier read arrives',
    steps: [...savedDidnt, read(did), 'land'],
    shows: didnt,
    sends: null,
  },
  {
    name: 'in flight / untouched / elsewhere',
    steps: [...savedDidnt, read(did), 'land', read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'in flight / touched / same',
    steps: [...savedDidnt, tap('did'), 'land', read(didnt)],
    shows: did,
    sends: did,
  },
  {
    name: 'in flight / touched / an earlier read arrives',
    steps: [...savedDidnt, tap('did'), read(did), 'land'],
    shows: did,
    sends: did,
  },
  {
    name: 'in flight / touched / elsewhere',
    steps: [...savedDidnt, tap('did'), 'land', read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'in flight / restored / same',
    steps: [...savedDidnt, tap('did'), tap('didnt'), 'land', read(didnt)],
    shows: didnt,
    sends: null,
  },
  {
    name: 'in flight / restored / elsewhere',
    steps: [...savedDidnt, tap('did'), tap('didnt'), 'land', read(did)],
    shows: did,
    sends: null,
  },
  // After the save, before the page is read again.
  {
    name: 'saved, not read / untouched / same',
    steps: [...savedDidnt, 'land'],
    shows: didnt,
    sends: null,
  },
  {
    name: 'saved, not read / untouched / elsewhere',
    steps: [...savedDidnt, 'land', read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'saved, not read / touched / not read yet',
    steps: [...savedDidnt, 'land', tap('did')],
    shows: did,
    sends: did,
  },
  {
    name: 'saved, not read / touched / same',
    steps: [...savedDidnt, 'land', tap('did'), read(didnt)],
    shows: did,
    sends: did,
  },
  {
    name: 'saved, not read / touched / elsewhere',
    steps: [...savedDidnt, 'land', tap('did'), read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'saved, not read / restored / same',
    steps: [...savedDidnt, 'land', tap('did'), tap('didnt')],
    shows: didnt,
    sends: null,
  },
  {
    name: 'saved, not read / restored / elsewhere',
    steps: [...savedDidnt, 'land', tap('did'), tap('didnt'), read(did)],
    shows: did,
    sends: null,
  },
  // After the page is read again.
  {
    name: 'read / untouched / same',
    steps: [...savedDidnt, 'land', read(didnt), read(didnt)],
    shows: didnt,
    sends: null,
  },
  {
    name: 'read / untouched / elsewhere',
    steps: [...savedDidnt, 'land', read(didnt), read(did)],
    shows: did,
    sends: null,
  },
  {
    name: 'read / touched / same',
    steps: [...savedDidnt, 'land', read(didnt), tap('did')],
    shows: did,
    sends: did,
  },
  {
    name: 'read / touched / elsewhere',
    steps: [...savedDidnt, 'land', read(didnt), read(did), tap('didnt')],
    shows: didnt,
    sends: didnt,
  },
  {
    name: 'read / restored / same',
    steps: [...savedDidnt, 'land', read(didnt), tap('did'), tap('didnt')],
    shows: didnt,
    sends: null,
  },
  {
    name: 'read / tapped both, ending on the answer saved here / elsewhere',
    steps: [...savedDidnt, 'land', read(didnt), read(did), tap('did'), tap('didnt')],
    shows: didnt,
    sends: didnt,
  },
  {
    name: 'read / tapped both, ending on the answer stored / elsewhere',
    steps: [...savedDidnt, 'land', read(didnt), read(did), tap('didnt'), tap('did')],
    shows: did,
    sends: null,
  },
]

// Every row starts from "Slow" stored. From "in flight" on, "Fast" was saved here.
const savedFast = [typed('Fast'), 'save'] as const
const slow: Stored = { note: 'Slow' }
const fast: Stored = { note: 'Fast' }
const newer: Stored = { note: 'Newer' }
const mine: Stored = { note: 'Mine' }

const NOTES: readonly Sequence[] = [
  // Before a save.
  { name: 'before / untouched / same', steps: [read(slow)], shows: slow, sends: null },
  { name: 'before / untouched / elsewhere', steps: [read(newer)], shows: newer, sends: null },
  { name: 'before / touched / same', steps: [typed('Mine'), read(slow)], shows: mine, sends: mine },
  {
    name: 'before / touched / elsewhere',
    steps: [typed('Mine'), read(newer)],
    shows: mine,
    sends: mine,
  },
  {
    name: 'before / restored / same',
    steps: [typed('Mine'), typed('Slow'), read(slow)],
    shows: slow,
    sends: null,
  },
  {
    name: 'before / restored / elsewhere since',
    steps: [typed('Mine'), typed('Slow'), read(newer)],
    shows: newer,
    sends: null,
  },
  {
    name: 'before / typed back to the first text / elsewhere before that',
    steps: [typed('Slow!'), read(newer), typed('Slow')],
    shows: slow,
    sends: slow,
  },
  {
    name: 'before / a space around it / same',
    steps: [typed('Slow '), read(slow)],
    shows: { note: 'Slow ' },
    sends: null,
  },
  {
    name: 'before / a space around it / elsewhere',
    steps: [typed('Slow '), read(newer)],
    shows: newer,
    sends: null,
  },
  // While the save is in flight.
  {
    name: 'in flight / untouched / same',
    steps: [...savedFast, 'land', read(fast)],
    shows: fast,
    sends: null,
  },
  {
    name: 'in flight / untouched / an earlier read arrives',
    steps: [...savedFast, read(newer), 'land'],
    shows: fast,
    sends: null,
  },
  {
    name: 'in flight / untouched / elsewhere',
    steps: [...savedFast, 'land', read(newer)],
    shows: newer,
    sends: null,
  },
  {
    name: 'in flight / touched / same',
    steps: [...savedFast, typed('Mine'), 'land', read(fast)],
    shows: mine,
    sends: mine,
  },
  {
    name: 'in flight / touched / elsewhere',
    steps: [...savedFast, typed('Mine'), 'land', read(newer)],
    shows: mine,
    sends: mine,
  },
  {
    name: 'in flight / typed back to the first text / same',
    steps: [...savedFast, typed('Slow'), 'land', read(fast)],
    shows: slow,
    sends: slow,
  },
  {
    name: 'in flight / restored / same',
    steps: [...savedFast, typed('Mine'), typed('Fast'), 'land', read(fast)],
    shows: fast,
    sends: null,
  },
  {
    name: 'in flight / restored / elsewhere',
    steps: [...savedFast, typed('Mine'), typed('Fast'), 'land', read(newer)],
    shows: newer,
    sends: null,
  },
  // After the save, before the page is read again.
  {
    name: 'saved, not read / untouched / same',
    steps: [...savedFast, 'land'],
    shows: fast,
    sends: null,
  },
  {
    name: 'saved, not read / touched / not read yet',
    steps: [...savedFast, 'land', typed('Mine')],
    shows: mine,
    sends: mine,
  },
  {
    name: 'saved, not read / touched / elsewhere',
    steps: [...savedFast, 'land', typed('Mine'), read(newer)],
    shows: mine,
    sends: mine,
  },
  {
    name: 'saved, not read / a space on the way to a word / same',
    steps: [...savedFast, 'land', typed('Fast '), read(fast)],
    shows: { note: 'Fast ' },
    sends: null,
  },
  {
    name: 'saved, not read / restored / same',
    steps: [...savedFast, 'land', typed('Mine'), typed('Fast')],
    shows: fast,
    sends: null,
  },
  {
    name: 'saved, not read / restored / elsewhere',
    steps: [...savedFast, 'land', typed('Mine'), typed('Fast'), read(newer)],
    shows: newer,
    sends: null,
  },
  // After the page is read again.
  {
    name: 'read / untouched / same',
    steps: [...savedFast, 'land', read(fast), read(fast)],
    shows: fast,
    sends: null,
  },
  {
    name: 'read / untouched / elsewhere',
    steps: [...savedFast, 'land', read(fast), read(newer)],
    shows: newer,
    sends: null,
  },
  {
    name: 'read / touched / same',
    steps: [...savedFast, 'land', read(fast), typed('Mine')],
    shows: mine,
    sends: mine,
  },
  {
    name: 'read / touched / elsewhere',
    steps: [...savedFast, 'land', read(fast), read(newer), typed('Mine')],
    shows: mine,
    sends: mine,
  },
  {
    name: 'read / restored / same',
    steps: [...savedFast, 'land', read(fast), typed('Mine'), typed('Fast')],
    shows: fast,
    sends: null,
  },
  {
    name: 'read / typed to the text saved here / elsewhere',
    steps: [...savedFast, 'land', read(fast), read(newer), typed('Mine'), typed('Fast')],
    shows: fast,
    sends: fast,
  },
  {
    name: 'read / typed to the text stored / elsewhere',
    steps: [...savedFast, 'land', read(fast), read(newer), typed('Mine'), typed('Newer')],
    shows: newer,
    sends: null,
  },
]

describe('DayCheckIn: what it shows, says and sends, by order of events', () => {
  it.each(ANSWERS)('answer: $name', check)
  it.each(NOTES)('note: $name', check)
})

describe('DayCheckIn: a save with no clear answer', () => {
  const lost = (): Promise<never> => Promise.reject(new Error('network'))
  const rate = (): void => {
    const group = screen.getByRole('radiogroup', { name: 'How was today?' })
    fireEvent.click(within(group).getAllByRole('radio')[2]!)
  }

  /** What was typed stays, and nothing says "Saved." or can send again. */
  async function staysUnsure(): Promise<void> {
    expect(screen.queryByText(/^(Saved\.|Not saved yet\.)$/)).toBeNull()
    expect(screen.getByText(UNSURE_SAVE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    const buttons = screen.getAllByRole('button', { name: /^(Save|Talk)/ })
    const sends = [
      saveMock,
      logMeasuresMock,
      vi.mocked(setDayRating),
      vi.mocked(startReflectionChat),
    ]
    sends.forEach((send) => send.mockClear())
    for (const button of buttons) {
      expect(button).toHaveAttribute('aria-disabled', 'true')
      await act(async () => fireEvent.click(button))
    }
    cleanup()
    sends.forEach((send) => expect(send).not.toHaveBeenCalled())
  }

  it.each([
    ['lost', () => saveMock.mockImplementationOnce(lost)],
    ['failed', () => saveMock.mockResolvedValueOnce({ error: 'Failed to save check-in' })],
  ])('%s: a page read by itself changes nothing typed', async (_name, fail) => {
    const { rerender } = render(day())
    fireEvent.click(radio('didnt'))
    type(noteBox(), 'Fast')
    fail()
    await press()
    rerender(day({ answer: 'did', note: 'Slow' }))
    expect(shownAnswer()).toBe('didnt')
    expect(noteBox()).toHaveValue('Fast')
    await staysUnsure()
  })

  it.each([
    ['an answer', () => fireEvent.click(radio('didnt')), () => fireEvent.click(radio('did'))],
    ['a note', () => type(noteBox(), 'Fast'), () => type(noteBox(), 'Slow')],
  ])('a rating saved beside %s that was lost, then put back', async (_name, edit, putBack) => {
    vi.mocked(setDayRating).mockResolvedValueOnce({ data: {} } as never)
    const { rerender } = render(day())
    rate()
    edit()
    saveMock.mockImplementationOnce(lost)
    await press()
    rerender(day())
    putBack()
    await staysUnsure()
  })

  it.each([
    ['lost', () => vi.mocked(setDayRating).mockImplementationOnce(lost)],
    [
      'failed',
      () => vi.mocked(setDayRating).mockResolvedValueOnce({ error: 'Failed to save note' }),
    ],
  ])('the day’s note %s: it stays, and going away sends nothing', async (_name, fail) => {
    render(day())
    rate()
    const box = screen.getByRole('textbox', { name: /note for today/i })
    type(box, 'Fast')
    fail()
    await press()
    expect(box).toHaveValue('Fast')
    await staysUnsure()
  })

  it('an answer saved, its goal value lost, then put back', async () => {
    const { rerender } = render(day({}, 3))
    fireEvent.click(radio('didnt'))
    type(pagesBox(), '5')
    logMeasuresMock.mockImplementationOnce(lost)
    await press()
    rerender(day(didnt, 3))
    type(pagesBox(), '3')
    await staysUnsure()
  })

  it('a read already on its way when the save was lost, then put back', async () => {
    const { rerender } = render(day())
    fireEvent.click(radio('didnt'))
    const land = holdLost()
    rerender(day())
    await land()
    fireEvent.click(radio('did'))
    await staysUnsure()
  })

  it.each([
    ['refused', () => saveMock.mockResolvedValueOnce({ error: 'Event not found' })],
    ['signed out', () => saveMock.mockResolvedValueOnce({ error: 'Unauthorized' })],
  ])('%s: the save works again and sends all of it', async (_name, refuse) => {
    render(day())
    fireEvent.click(radio('didnt'))
    refuse()
    await press()
    expect(screen.queryByText(UNSURE_SAVE)).toBeNull()
    await press()
    expect(saveMock).toHaveBeenCalledTimes(2)
    expect(saveMock).toHaveBeenLastCalledWith({ entries: [{ eventId: WALK_ID, answer: 'didnt' }] })
    expect(status()).toBe('Saved.')
  })

  function holdLost(): () => Promise<void> {
    let fail: (error: Error) => void = () => {}
    saveMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    return () => act(async () => fail(new Error('network')))
  }
})

describe('DayCheckIn: the page read that comes with a save', () => {
  /** Holds the page as the router does: a save's own read arrives in a transition begun by the save. */
  function Page({ reads }: { readonly reads: readonly Stored[] }): React.JSX.Element {
    const [shown, setShown] = React.useState(() => day())
    saveMock.mockImplementation(async () => {
      const [next] = reads
      await Promise.resolve()
      React.startTransition(() => setShown(day(next)))
      return SAVED
    })
    return shown
  }

  it.each([
    ['its own answer', didnt, 'didnt'],
    ['an answer changed elsewhere since', did, 'did'],
  ])('shows %s, and has nothing to send', async (_name, stored, shows) => {
    render(<Page reads={[stored]} />)
    fireEvent.click(radio('didnt'))
    await press()
    expect(shownAnswer()).toBe(shows)
    expect(status()).toBe('Saved.')
    saveMock.mockClear()
    await press()
    expect(saveMock).not.toHaveBeenCalled()
  })
})

describe('DayCheckIn: an event that leaves the day and comes back', () => {
  it('shows what is stored for a part that was saved, and keeps one that was not', async () => {
    const { rerender } = render(day())
    fireEvent.click(radio('didnt'))
    await press()
    type(noteBox(), 'Mine')
    rerender(day(null))
    rerender(day())
    expect(shownAnswer()).toBe('did')
    expect(noteBox()).toHaveValue('Mine')
  })
})

describe('DayCheckIn: a save turned away before anything was stored', () => {
  it.each([
    ['signed out', new Error(SIGNED_OUT_ACTION_MESSAGE)],
    ['an old page', new UnrecognizedActionError('Server Action not found')],
  ])('leaves a part put back after it untouched: %s', async (_, error) => {
    saveMock.mockRejectedValueOnce(error)
    render(day())
    fireEvent.click(radio('didnt'))
    await press()
    expect(status()).toBe('Not saved yet.')
    fireEvent.click(radio('did'))
    await press()
    expect(alertText()).toBe(NOTHING_NEW)
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it('leaves a goal value put back after it untouched', async () => {
    logMeasuresMock.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE))
    render(day({}, 12))
    type(pagesBox(), '20')
    await press()
    type(pagesBox(), '12')
    await press()
    expect(alertText()).toBe(NOTHING_NEW)
    expect(logMeasuresMock).toHaveBeenCalledTimes(1)
  })
})

describe('DayCheckIn: "Nothing new to save."', () => {
  it('reads the page again, and shows what another device stored', async () => {
    const { rerender } = render(day())
    refreshMock.mockImplementation(() => rerender(day({ answer: 'didnt', note: 'Newer' })))
    fireEvent.click(radio('didnt'))
    fireEvent.click(radio('did'))
    type(noteBox(), 'Slow ')
    await press()
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(saveMock).not.toHaveBeenCalled()
    expect(shownAnswer()).toBe('didnt')
    expect(noteBox()).toHaveValue('Newer')
  })

  it('goes once something is changed', async () => {
    render(day())
    await press()
    expect(alertText()).toBe(NOTHING_NEW)
    fireEvent.click(radio('didnt'))
    expect(alertText()).toBe('')
  })
})

describe('DayCheckIn: goal values against the last read', () => {
  const sent = (value: number): unknown => ({
    eventId: WALK_ID,
    entries: [{ measureId: PAGES_ID, value }],
  })

  it.each([
    ['another value', 7, '7'],
    ['no value', null, ''],
  ])('shows %s stored elsewhere after a save here', async (_name, stored, shows) => {
    const { rerender } = render(day({}, null))
    type(pagesBox(), '5')
    await press()
    expect(logMeasuresMock).toHaveBeenLastCalledWith(sent(5))
    expect(pagesBox()).toHaveValue('5')
    rerender(day({}, 5))
    expect(pagesBox()).toHaveValue('5')
    rerender(day({}, stored))
    expect(pagesBox()).toHaveValue(shows)
    expect(status()).toBe('Saved.')
  })

  it('sends the value saved here again once another one is stored', async () => {
    const { rerender } = render(day({}, null))
    type(pagesBox(), '5')
    await press()
    rerender(day({}, 5))
    rerender(day({}, 7))
    type(pagesBox(), '5')
    expect(status()).toBe('Not saved yet.')
    logMeasuresMock.mockClear()
    await press()
    expect(logMeasuresMock.mock.calls).toEqual([[sent(5)]])
  })

  it('keeps a typed value over one stored elsewhere, and sends it', async () => {
    const { rerender } = render(day({}, 3))
    type(pagesBox(), '5')
    rerender(day({}, 7))
    expect(pagesBox()).toHaveValue('5')
    await press()
    expect(logMeasuresMock.mock.calls).toEqual([[sent(5)]])
  })

  it('keeps a value typed after a save, before the page is read again', async () => {
    const { rerender } = render(day({}, null))
    type(pagesBox(), '5')
    await press()
    type(pagesBox(), '6')
    rerender(day({}, 5))
    expect(pagesBox()).toHaveValue('6')
    expect(status()).toBe('Not saved yet.')
  })

  it('keeps a typed value while its goal is off the page', () => {
    const { rerender } = render(day({}, 3))
    type(pagesBox(), '5')
    rerender(day({}))
    rerender(day({}))
    rerender(day({}, 7))
    expect(pagesBox()).toHaveValue('5')
    expect(status()).toBe('Not saved yet.')
  })

  it('drops a saved value once its goal no longer asks for it', async () => {
    const { rerender } = render(day({}, null))
    type(pagesBox(), '5')
    await press()
    rerender(day({}))
    rerender(day({}, 7))
    expect(pagesBox()).toHaveValue('7')
  })
})

describe('DayCheckIn: the day’s note against the last read', () => {
  const rateMock = vi.mocked(setDayRating)
  const DATE = '2026-12-07'

  /** The card of a rated day with a note, as one read of the page gives it. */
  function rated(rating: DayRating, note: string | null, stored: Stored = {}): React.JSX.Element {
    const card = day(stored)
    return React.cloneElement(card, { note, reflection: { ...card.props.reflection, rating } })
  }

  function dayNote(): HTMLElement {
    return screen.getByRole('textbox', { name: /note for today/i })
  }

  // Braces: a function returned from here would be called as the test's cleanup.
  beforeEach(() => {
    rateMock.mockReset().mockResolvedValue({ data: {} } as never)
  })

  it.each(['Save check-in', 'Save note'])(
    'typed text stays when %s is refused for a changed day, and is stored next',
    async (name) => {
      const { rerender } = render(rated(3, 'Old'))
      type(dayNote(), 'Mine')
      rateMock.mockImplementationOnce(async () => {
        rerender(rated(5, 'Theirs'))
        return { error: 'This day was changed somewhere else' }
      })
      const button = screen.getByRole('button', { name })
      await act(async () => fireEvent.click(button))
      expect(dayNote()).toHaveValue('Mine')
      expect(status()).toBe('Not saved yet.')
      await act(async () => fireEvent.click(button))
      expect(rateMock.mock.calls).toEqual([
        [{ date: DATE, rating: 3, note: 'Mine', expectedRating: 3 }],
        [{ date: DATE, rating: 5, note: 'Mine', expectedRating: 5 }],
      ])
      expect(status()).toBe('Saved.')
    },
  )

  it('another day’s card shows that day’s own note, once this one is saved', async () => {
    const { rerender } = render(rated(3, 'Old'))
    type(dayNote(), 'Mine')
    const next = rated(4, 'Next day')
    const reflection = { ...next.props.reflection, date: '2026-12-08' }
    rerender(React.cloneElement(next, { reflection }))
    const held = screen.getByRole('textbox', { name: /note for yesterday/i })
    expect(held).toHaveValue('Mine')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(dayNote()).toHaveValue('Next day')
    expect(rateMock.mock.calls).toEqual([
      [{ date: DATE, rating: 3, note: 'Mine', expectedRating: 3 }],
    ])
  })

  /**
   * The day as the server holds it. A press replaces the note; a save made on
   * its own keeps another one (`mergedNote`, src/server/core/day-ratings.ts).
   */
  function noteServer(note: string): { note: string } {
    const row = { note }
    rateMock.mockImplementation(async (input) => {
      const sent = input as { note: string; noteFrom?: string; noteSent?: string }
      const answer = { date: DATE, rating: 3 as const }
      if (sent.noteFrom === undefined) {
        row.note = sent.note
        return { data: answer }
      }
      const lines = row.note.split('\n')
      if (row.note === sent.noteFrom || row.note === sent.noteSent) row.note = sent.note
      else if (sent.note === '') return { data: { ...answer, note: row.note } }
      else if (lines.at(-1) === sent.noteSent)
        row.note = [...lines.slice(0, -1), sent.note].join('\n')
      else if (lines.at(-1) !== sent.note) row.note += `\n${sent.note}`
      return { data: { ...answer, note: row.note } }
    })
    return row
  }
  const hide = (): Promise<void> =>
    act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })

  it('hide, more text, hide, press: another device’s note stays with this one', async () => {
    const row = noteServer('Theirs')
    render(rated(3, 'Old'))
    type(dayNote(), 'Mine')
    await hide()
    expect(row.note).toBe('Theirs\nMine')
    expect(dayNote()).toHaveValue('Theirs\nMine')
    expect(status()).not.toBe('Not saved yet.')
    type(dayNote(), 'Theirs\nMine, more')
    await hide()
    expect(row.note).toBe('Theirs\nMine, more')
    type(dayNote(), 'Only this')
    await press()
    expect(row.note).toBe('Only this')
  })

  it('leaving with a stale note keeps both, the text once', async () => {
    const row = noteServer('Theirs')
    const { unmount } = render(rated(3, 'Old'))
    type(dayNote(), 'Mine')
    await hide()
    await act(async () => unmount())
    expect(row.note).toBe('Theirs\nMine')
    expect(rateMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['clears the text saved just before', null, ''],
    ['leaves a note written since', 'Theirs', 'Theirs'],
  ])('a note emptied and left before its save answers %s', async (_name, since, left) => {
    const row = noteServer('Old')
    const { unmount } = render(rated(3, 'Old'))
    type(dayNote(), 'Mine')
    const server = rateMock.getMockImplementation()!
    let land: () => void = () => {}
    rateMock.mockImplementationOnce(async (input) => {
      const answered = await server(input)
      if (since !== null) row.note = since
      await new Promise<void>((resolve) => (land = resolve))
      return answered
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    type(dayNote(), '')
    await act(async () => unmount())
    await act(async () => land())
    expect(row.note).toBe(left)
  })

  it('typed text stays, unsaved, when its write is refused and the answers save', async () => {
    const { rerender } = render(rated(3, 'Old'))
    fireEvent.click(radio('didnt'))
    type(dayNote(), 'Mine')
    rateMock.mockResolvedValueOnce({ error: 'Too many requests' })
    await press()
    rerender(rated(3, 'Theirs', didnt))
    expect(dayNote()).toHaveValue('Mine')
    expect(status()).toBe('Not saved yet.')
    expect(alertText()).toBe('Too many requests')
  })

  it.each([
    ['lost', () => Promise.reject(new Error('network'))],
    ['failed', () => Promise.resolve({ error: 'Failed to save rating' })],
  ])('sends nothing on going away once a rating in flight is %s', async (_name, end) => {
    let land: () => void = () => {}
    rateMock.mockImplementationOnce(() =>
      new Promise<void>((resolve) => (land = resolve)).then(end as () => Promise<never>),
    )
    render(rated(3, null))
    const group = screen.getByRole('radiogroup', { name: 'How was today?' })
    fireEvent.click(within(group).getAllByRole('radio')[4]!)
    await press()
    type(dayNote(), 'Mine')
    cleanup()
    await act(async () => {
      land()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(rateMock.mock.calls).toEqual([[{ date: DATE, rating: 5 }]])
  })
})

describe('DayCheckIn: a row refused for what happened elsewhere', () => {
  const READ_ID = '22222222-2222-4222-8222-222222222222'
  const READ: DayReflectionEvent = { ...WALK, id: READ_ID, title: 'Read' }

  function page(...events: DayReflectionEvent[]): React.JSX.Element {
    const card = day()
    return React.cloneElement(card, { reflection: { ...card.props.reflection, events } })
  }

  it.each([
    ['its event is gone', 'Event not found', [WALK]],
    [
      'it is checked in on its session page',
      'Check this session in on its session page',
      [WALK, { ...READ, sessionCheckIn: true }],
    ],
  ])('the rest is kept and saved: %s', async (_name, error, events) => {
    const { rerender } = render(page(WALK, READ))
    type(noteBox(), 'Mine')
    const other = screen.getByRole('radiogroup', { name: 'Did you do it? Read' })
    fireEvent.click(within(other).getByRole('radio', { name: "Didn't" }))
    saveMock.mockImplementationOnce(async () => {
      rerender(page(...events))
      return { error }
    })
    await press()
    expect(alertText()).toBe(error)
    expect(noteBox()).toHaveValue('Mine')
    await press()
    expect(saveMock).toHaveBeenLastCalledWith({ entries: [{ eventId: WALK_ID, note: 'Mine' }] })
    expect(status()).toBe('Saved.')
  })
})

describe('DayCheckIn: a goal value whose stored answer is gone', () => {
  const REFUSED = { error: 'Save the check-in first' }

  it.each([
    ['shown', () => {}, 'did'],
    ['pressed again', () => fireEvent.click(radio('did')), 'did'],
    ['changed', () => fireEvent.click(radio('didnt')), 'didnt'],
  ])('the next save sends the answer as %s, then the value', async (_name, choose, answer) => {
    render(day({}, 3))
    type(pagesBox(), '5')
    logMeasuresMock.mockResolvedValueOnce(REFUSED)
    await press()
    expect(alertText()).toBe(REFUSED.error)
    expect(saveMock).not.toHaveBeenCalled()
    choose()
    expect(shownAnswer()).toBe(answer)
    await press()
    expect(saveMock.mock.calls).toEqual([
      [{ entries: [{ eventId: WALK_ID, answer, note: 'Slow' }] }],
    ])
    expect(logMeasuresMock).toHaveBeenCalledTimes(2)
    expect(status()).toBe('Saved.')
  })

  it.each([
    ['shown', () => {}, 'Slow'],
    ['typed', () => type(noteBox(), 'Mine'), 'Mine'],
    ['typed since', () => {}, 'Later'],
  ])('the note %s goes with the answer, as neither is stored', async (when, edit, note) => {
    render(day({ answer: 'did', note: 'Slow' }, 3))
    edit()
    type(pagesBox(), '5')
    logMeasuresMock.mockResolvedValueOnce(REFUSED)
    await press()
    if (when === 'typed since') type(noteBox(), 'Later')
    expect(noteBox()).toHaveValue(note)
    saveMock.mockClear()
    await press()
    expect(saveMock.mock.calls).toEqual([
      [{ entries: [{ eventId: WALK_ID, answer: 'did', note }] }],
    ])
  })

  it('keeps an answer chosen while the value was on its way', async () => {
    let land: (result: unknown) => void = () => {}
    logMeasuresMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
    render(day({}, 3))
    type(pagesBox(), '5')
    await press()
    fireEvent.click(radio('didnt'))
    await act(async () => land(REFUSED))
    expect(shownAnswer()).toBe('didnt')
  })
})

describe('DayCheckIn: a refused goal value beside a save with no clear answer', () => {
  it('names no message that is not on the page', async () => {
    render(day({}, 3))
    fireEvent.click(radio('didnt'))
    type(pagesBox(), '5')
    logMeasuresMock.mockResolvedValueOnce({ error: 'Too high for Pages read', measureId: PAGES_ID })
    vi.mocked(setDayRating).mockRejectedValueOnce(new Error('network'))
    const group = screen.getByRole('radiogroup', { name: 'How was today?' })
    fireEvent.click(within(group).getAllByRole('radio')[2]!)
    await press()
    expect(screen.getByText(UNSURE_SAVE)).toBeInTheDocument()
    const ids = [...document.querySelectorAll('[aria-describedby]')].flatMap((el) =>
      el.getAttribute('aria-describedby')!.split(' '),
    )
    expect(ids.filter((id) => document.getElementById(id) === null)).toEqual([])
  })
})
