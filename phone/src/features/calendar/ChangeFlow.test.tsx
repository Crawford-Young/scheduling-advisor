import { act, fireEvent, render, renderHook, screen } from '@testing-library/react-native'
import { useEffect, useEffectEvent, type ReactElement, type ReactNode } from 'react'
import { AccessibilityInfo } from 'react-native'

import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import { createDemoSource } from '@/demo/demo-source'
import type { EventChanges, EventDetail, ScheduleEvent, SeriesDeletePreview } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import {
  ChangeQuestion,
  ChangeSheet,
  isOnShow,
  presentTimeText,
  useChangeQuestions,
  type ChangeQuestions,
} from './ChangeFlow'
import { SheetHost } from './Sheet'
import { at, makeEvent } from './testing'

jest.mock('expo-crypto', () => ({ randomUUID: () => 'id' }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const TITLED: EventChanges = { title: 'Clay' }
const SINGLE = makeEvent('one', at('17:30'), at('18:30'))
const FIXED = { ...SINGLE, fixed: true }
const IN_SERIES = { ...SINGLE, seriesId: 'series' }
const SAVED: EventDetail = { ...SINGLE, description: null, title: 'Clay', plan: null }
const PREVIEW: SeriesDeletePreview = {
  seriesId: 'series',
  title: 'one',
  fixed: false,
  keptSessions: 2,
  keptAddedEvents: 1,
}
const SAVES: ApiResult<never> = { ok: true, data: { outcome: 'saved', event: SAVED } as never }
const DELETES: ApiResult<never> = { ok: true, data: { outcome: 'deleted' } as never }

const fails = (error: ApiFailure): ApiResult<never> => ({ ok: false, error })
const refused = (code: ApiFailure['code'], event?: EventDetail): ApiResult<never> =>
  fails({ kind: 'refused', status: 409, ...(code && { code }), ...(event && { event }) })
const pass = (ms = 1_500): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))
const button = (name: string) => screen.getByRole('button', { name })

let source: CybondSource
let edit: jest.SpiedFunction<CybondSource['editEvent']>
let remove: jest.SpiedFunction<CybondSource['deleteEvent']>
let said: jest.SpiedFunction<typeof AccessibilityInfo.announceForAccessibility>
const [onSaved, onDeleted, onCancel] = [jest.fn(), jest.fn(), jest.fn()]

/** A tap later than a double tap, and time for its answer. */
async function press(name: string): Promise<void> {
  await pass()
  await fireEvent.press(button(name))
  await pass()
}

interface AskedProps {
  readonly event: ScheduleEvent
  readonly changes: EventChanges | null
}

/** Asks at once, so that each test starts at the question. */
function Asked({ event, changes }: AskedProps): ReactElement | null {
  const questions = useChangeQuestions({ onSaved, onDeleted })
  const start = useEffectEvent(() => questions.ask(event, changes))
  useEffect(() => start(), [])
  if (!isOnShow(questions.stage)) return null
  return (
    <SheetHost>
      <ChangeSheet questions={questions} timeZone="UTC" use24h={false} onCancel={onCancel} />
    </SheetHost>
  )
}

async function show(event: ScheduleEvent, changes: EventChanges | null) {
  const view = await render(
    <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
      <Asked event={event} changes={changes} />
    </DataProvider>,
  )
  await pass()
  return view
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  source = createDemoSource()
  edit = jest.spyOn(source, 'editEvent').mockResolvedValue(SAVES)
  remove = jest.spyOn(source, 'deleteEvent').mockResolvedValue(DELETES)
  jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue({ ok: true, data: PREVIEW })
  said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockReturnValue(undefined)
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('a change', () => {
  it('of a single event is sent at once, with nothing on show', async () => {
    edit.mockReturnValue(new Promise(() => undefined))
    await show(SINGLE, TITLED)

    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]?.[1]).toMatchObject({ title: 'Clay' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('hands on the saved event and says so', async () => {
    await show(SINGLE, TITLED)

    expect(onSaved).toHaveBeenCalledWith(SAVED)
    expect(said).toHaveBeenCalledWith('Event saved')
  })

  it.each([
    ['This event', 'event'],
    ['All in series', 'series'],
  ])('of a series asks how much of it: %s', async (label, scope) => {
    await show(IN_SERIES, TITLED)
    expect(edit).not.toHaveBeenCalled()

    await press(label)

    expect(edit.mock.calls[0]?.[1]).toMatchObject({ scope })
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('of a fixed event waits for a yes, and sends it along', async () => {
    await show(FIXED, TITLED)
    expect(screen.getByText('This event is fixed. Change it anyway?')).toBeOnTheScreen()
    expect(edit).not.toHaveBeenCalled()

    await press('Change it')

    expect(edit.mock.calls[0]?.[1]).toMatchObject({ allowFixed: true })
  })

  it('asks when the event turns out to be fixed by now', async () => {
    edit.mockResolvedValueOnce(refused('event_fixed'))
    await show(SINGLE, TITLED)

    await press('Change it')

    expect(edit.mock.calls[0]?.[1]).not.toHaveProperty('allowFixed')
    expect(edit.mock.calls[1]?.[1]).toMatchObject({ allowFixed: true })
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('that nobody answered can be sent again as it was', async () => {
    edit.mockResolvedValueOnce(fails({ kind: 'offline' }))
    await show(SINGLE, TITLED)
    expect(screen.getByText(/There is no connection/)).toBeOnTheScreen()

    await press('Try again')

    expect(edit.mock.calls[1]).toEqual(edit.mock.calls[0])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('is not closed on its way', async () => {
    await show(FIXED, TITLED)
    edit.mockReturnValue(new Promise(() => undefined))
    await press('Change it')
    await press('Close')

    expect(edit).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('is sent once for two calls before the next drawing', async () => {
    const wrapper = ({ children }: { readonly children: ReactNode }): ReactElement => (
      <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
        {children}
      </DataProvider>
    )
    const { result } = await renderHook(() => useChangeQuestions({ onSaved, onDeleted }), {
      wrapper,
    })
    await pass()
    await act(() => {
      result.current.ask(FIXED, TITLED)
    })
    edit.mockReturnValue(new Promise(() => undefined))
    await act(() => {
      result.current.confirm()
      result.current.confirm()
      // Nor does the next change take the place of one on its way.
      result.current.ask(FIXED, null)
    })
    await pass()

    expect(edit).toHaveBeenCalledTimes(1)
    expect(result.current.stage).toEqual({ name: 'sending', asked: true })
  })

  it('of an event changed elsewhere says what it is now', async () => {
    const event = { ...SAVED, startAt: at('19:00'), endAt: at('20:00') }
    edit.mockResolvedValue(refused('event_changed', event))
    await show(SINGLE, TITLED)

    expect(screen.getByText('This event was changed somewhere else')).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 7:00 to 8:00 PM now.')).toBeOnTheScreen()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('that is refused says why', async () => {
    edit.mockResolvedValue(refused('series_has_fixed'))
    await show(SINGLE, TITLED)

    expect(screen.getByText(/fixed/)).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('reaches nobody once the person has left', async () => {
    let answer: (value: ApiResult<never>) => void = () => undefined
    edit.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { unmount } = await show(SINGLE, TITLED)
    await unmount()
    answer(SAVES)
    await pass()

    expect(onSaved).not.toHaveBeenCalled()
    expect(said).not.toHaveBeenCalledWith('Event saved')
  })
})

describe('a delete', () => {
  it('always asks', async () => {
    await show(SINGLE, null)
    expect(screen.getByText('Delete this event?')).toBeOnTheScreen()
    expect(remove).not.toHaveBeenCalled()

    await press('Delete event')

    expect(remove).toHaveBeenCalledTimes(1)
    expect(onDeleted).toHaveBeenCalledTimes(1)
    expect(said).toHaveBeenCalledWith('Event deleted')
  })

  it('of a fixed event says so in the one question', async () => {
    await show(FIXED, null)
    expect(screen.getByText('This event is fixed. Delete this event anyway?')).toBeOnTheScreen()

    await press('Delete event')

    expect(remove.mock.calls[0]?.[1]).toMatchObject({ allowFixed: 'true' })
  })

  it('of an event changed elsewhere says that it is still there', async () => {
    remove.mockResolvedValue(refused('event_changed', { ...SAVED, startAt: at('19:00') }))
    await show(SINGLE, null)
    await press('Delete event')

    expect(screen.getByText('It was not deleted.')).toBeOnTheScreen()
    expect(screen.queryByText('Your change was not saved.')).toBeNull()
  })

  it('asks again when the event is fixed by now', async () => {
    remove.mockResolvedValueOnce(refused('event_fixed'))
    await show(SINGLE, null)
    await press('Delete event')
    await press('Delete event')

    expect(remove.mock.calls[1]?.[1]).toMatchObject({ allowFixed: 'true' })
  })

  it('of one session of a series asks for that one', async () => {
    await show(IN_SERIES, null)
    await press('This event')
    await press('Delete event')

    expect(remove.mock.calls[0]?.[1]).toMatchObject({ scope: 'event' })
  })

  it('is not confirmed by the second half of a double tap', async () => {
    await show(IN_SERIES, null)
    await fireEvent.press(button('This event'))
    await fireEvent.press(button('Delete event'))
    await pass()

    expect(remove).not.toHaveBeenCalled()
  })

  it('of a series first says what stays', async () => {
    await show(IN_SERIES, null)
    await press('All in series')

    expect(screen.getByText(/^2 sessions to come stay, because/)).toBeOnTheScreen()
    expect(screen.getByText('1 event you added to it will stay.')).toBeOnTheScreen()
    expect(remove).not.toHaveBeenCalled()

    await press('Delete all in series')
    expect(remove.mock.calls[0]?.[1]).toMatchObject({ scope: 'series' })
  })

  it('of a series that is fixed by now asks again, and still says what stays', async () => {
    remove.mockResolvedValueOnce(refused('event_fixed'))
    await show(IN_SERIES, null)
    await press('All in series')
    await press('Delete all in series')

    expect(screen.getByText(/^2 sessions to come stay, because/)).toBeOnTheScreen()
    await press('Delete all in series')
    expect(remove.mock.calls[1]?.[1]).toMatchObject({ scope: 'series', allowFixed: 'true' })
  })

  it('of a fixed series that keeps nothing says only what goes', async () => {
    const data = { ...PREVIEW, fixed: true, keptSessions: 0, keptAddedEvents: 0 }
    jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue({ ok: true, data })
    await show(IN_SERIES, null)
    await press('All in series')

    expect(
      screen.getByText('This series is fixed. Delete all in the series anyway?'),
    ).toBeOnTheScreen()
    expect(screen.queryByText(/to come stay/)).toBeNull()
    expect(screen.queryByText(/you added/)).toBeNull()
  })

  it.each([
    [refused('not_in_series'), false],
    [fails({ kind: 'offline' }), true],
  ])('of a series that could not be looked up deletes nothing', async (answer, canRetry) => {
    jest.spyOn(source, 'getSeriesDeletePreview').mockResolvedValue(answer)
    await show(IN_SERIES, null)
    await press('All in series')

    expect(screen.queryAllByRole('button', { name: 'Try again' })).toHaveLength(canRetry ? 1 : 0)
    expect(screen.queryByRole('button', { name: 'Delete all in series' })).toBeNull()
    expect(remove).not.toHaveBeenCalled()
  })
})

it('of a series that was not answered is looked up again by Try again', async () => {
  const preview = jest.spyOn(source, 'getSeriesDeletePreview')
  preview.mockResolvedValueOnce(fails({ kind: 'offline' }))
  await show(IN_SERIES, null)
  await press('All in series')
  expect(screen.getByText(/There is no connection/)).toBeOnTheScreen()

  await press('Try again')

  expect(preview).toHaveBeenCalledTimes(2)
  expect(button('Delete all in series')).toBeOnTheScreen()
})

/** The questions alone, to call what no button on show calls. */
async function questionsOnly(): Promise<{ readonly current: ChangeQuestions }> {
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactElement => (
    <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
      {children}
    </DataProvider>
  )
  const { result } = await renderHook(() => useChangeQuestions({ onSaved, onDeleted }), {
    wrapper,
  })
  await pass()
  return result
}

it('takes no answer to a question that is not asked', async () => {
  const questions = await questionsOnly()
  await act(() => {
    questions.current.chooseScope('series')
    questions.current.confirm()
    questions.current.retry()
  })
  expect(questions.current.stage).toBeNull()

  await act(() => questions.current.ask(IN_SERIES, TITLED))
  await act(() => questions.current.confirm())

  expect(questions.current.stage).toEqual({ name: 'scope' })
  expect(edit).not.toHaveBeenCalled()
})

it('keeps what is on its way, also when asked to drop it', async () => {
  edit.mockReturnValue(new Promise(() => undefined))
  const questions = await questionsOnly()
  await act(() => questions.current.ask(SINGLE, TITLED))
  await act(() => {
    questions.current.dismiss()
    questions.current.chooseScope('series')
  })

  expect(questions.current.stage).toEqual({ name: 'sending', asked: false })
  expect(edit).toHaveBeenCalledTimes(1)
})

/** A question in a form: nothing around it says what Cancel does. */
function InAForm(): ReactElement {
  const questions = useChangeQuestions({ onSaved })
  const start = useEffectEvent(() => questions.ask(FIXED, TITLED))
  useEffect(() => start(), [])
  return <ChangeQuestion questions={questions} timeZone="UTC" use24h={false} />
}

it('in a form only drops the question on Cancel', async () => {
  await render(
    <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
      <InAForm />
    </DataProvider>,
  )
  await press('Cancel')

  expect(screen.queryByRole('button')).toBeNull()
  expect(edit).not.toHaveBeenCalled()
})

it('is left by Cancel and by a tap beside it, with nothing sent', async () => {
  await show(FIXED, TITLED)
  await press('Cancel')
  await fireEvent.press(screen.getByTestId('sheet-backdrop', { includeHiddenElements: true }))

  expect(onCancel).toHaveBeenCalledTimes(2)
  expect(edit).not.toHaveBeenCalled()
})

it('names the present time of an event, of one all day and of one without a time', () => {
  const clock = { timeZone: 'UTC', use24h: false }
  const day = { startAt: '2027-01-05T00:00:00.000Z', endAt: '2027-01-05T23:59:00.000Z' }
  expect(presentTimeText({ ...day, allDay: true }, clock)).toBe(
    'It is on Tuesday, January 5, all day now.',
  )
  // All day on January 5 in Berlin.
  const berlin = { startAt: '2027-01-04T23:00:00.000Z', endAt: '2027-01-05T22:59:00.000Z' }
  expect(
    presentTimeText({ ...berlin, allDay: true }, { ...clock, timeZone: 'America/New_York' }),
  ).toBe('It is on Tuesday, January 5, all day now.')
  expect(presentTimeText({ startAt: null, endAt: null, allDay: false }, clock)).toBe(
    'It has no time now.',
  )
})
