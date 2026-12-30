import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { AccessibilityInfo } from 'react-native'

import type { ErrorCode } from '@/api/contract'
import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import { createDemoSource } from '@/demo/demo-source'
import type { CreateEventRequest, EventDetail } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'
import { SheetHost } from '../Sheet'
import { at, TODAY, TOMORROW } from '../testing'
import { EventEditor, type EditorStart } from './EventEditor'

let mockIds = 0
jest.mock('expo-crypto', () => ({
  randomUUID: () => `10000000-0000-4000-8000-${String((mockIds += 1)).padStart(12, '0')}`,
}))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const HIDDEN = { includeHiddenElements: true }
/** Tuesday, 6:30 PM. */
const NEW: EditorStart = { kind: 'new', slot: { day: TODAY, minute: 18 * 60 + 30 } }
const LIBRARY = '20000000-0000-4000-8000-000000000001'

const fails = (error: ApiFailure): ApiResult<never> => ({ ok: false, error })
const OFFLINE = fails({ kind: 'offline' })
const refused = (code: ErrorCode): ApiResult<never> => fails({ kind: 'refused', status: 409, code })
const pass = (ms = 1_500): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))
const button = (name: string) => screen.getByRole('button', { name })
const radio = (name: string) => screen.getByRole('radio', { name })
const field = (name: string) => screen.getByLabelText(name)

let source: CybondSource
let create: jest.SpiedFunction<CybondSource['createEvent']>
let edit: jest.SpiedFunction<CybondSource['editEvent']>
let said: jest.SpiedFunction<typeof AccessibilityInfo.announceForAccessibility>
const [onSaved, onClose, onPropose] = [jest.fn(), jest.fn(), jest.fn()]

/** A tap later than a double tap, and time for its answer. */
async function press(name: string, role: 'button' | 'radio' | 'switch' = 'button'): Promise<void> {
  await pass()
  await fireEvent.press(screen.getByRole(role, { name }))
  await pass()
}

const type = (label: string, text: string) => fireEvent.changeText(field(label), text)
/** The phone's back reaches the modal around what is on show. */
const back = () => fireEvent(screen.getByTestId('sheet-backdrop', HIDDEN), 'requestClose')

/** The question's own button: the handle of the sheet has the same name. */
async function closeQuestion(): Promise<void> {
  await fireEvent.press(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
  await pass()
}

const editor = (start: EditorStart, use24h: boolean) => (
  <DataProvider mode="demo" makeSource={() => source} store={createMemoryStore()}>
    <SheetHost>
      <EventEditor
        start={start}
        timeZone="UTC"
        use24h={use24h}
        onSaved={onSaved}
        onClose={onClose}
        onPropose={onPropose}
      />
    </SheetHost>
  </DataProvider>
)

async function show(start: EditorStart = NEW, use24h = false) {
  const view = await render(editor(start, use24h))
  await pass()
  return view
}

/** An event the source has, as it is loaded. */
async function held(over: Partial<CreateEventRequest> = {}): Promise<EventDetail> {
  const request = { id: LIBRARY, title: 'Library', startAt: at('17:30'), endAt: at('18:30') }
  const answer = await source.createEvent({ ...request, ...over })
  if (!answer.ok) throw new Error('The demo did not take it')
  create.mockClear()
  return answer.data.event
}

async function stored(id: string): Promise<EventDetail> {
  const answer = await source.getEvent(id)
  if (!answer.ok) throw new Error('It is not there')
  return answer.data
}

/** Another device moves it from 5:30 to 7 PM. */
async function moveElsewhere(event: EventDetail): Promise<void> {
  const { startAt, endAt, allDay } = event
  const timeSeen = { startAt, endAt, allDay }
  const time = { startAt: at('19:00'), endAt: at('20:00') }
  await source.editEvent(event.id, { scope: 'event', timeSeen, ...time })
  edit.mockClear()
}

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('16:52')) })
  jest.clearAllMocks()
  mockIds = 0
  source = createDemoSource({ timeZone: 'UTC' })
  create = jest.spyOn(source, 'createEvent')
  edit = jest.spyOn(source, 'editEvent')
  said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockReturnValue(undefined)
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('the quick sheet', () => {
  it('starts with the title, at the time it was opened for, able to move', async () => {
    await show()

    expect(field('Title')).toHaveProp('autoFocus', true)
    expect(button('Starts, Tue, 6:30 PM')).toBeOnTheScreen()
    expect(button('Length, 45 min')).toBeOnTheScreen()
    expect(radio('Can move')).toBeChecked()
    expect(radio('Fixed')).not.toBeChecked()
    expect(screen.queryByText(/repeat/i)).toBeNull()
  })

  it('adds the event, hands it on and says so', async () => {
    await show()
    await type('Title', 'Water the plants')
    await press('Fixed', 'radio')
    await press('Add event')

    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Water the plants',
        startAt: at('18:30'),
        endAt: at('19:15'),
        fixed: true,
      }),
    )
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ title: 'Water the plants' }))
    expect(said).toHaveBeenCalledWith('Event saved')
    expect(edit).not.toHaveBeenCalled()
  })

  it('can be used at once, without a wait after it opened', async () => {
    await render(editor(NEW, false))
    await type('Title', 'Water the plants')
    await fireEvent.press(button('Add event'))
    await pass()

    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('asks for a title, and sends nothing without one', async () => {
    await show()
    await press('Add event')

    expect(screen.getByText('Give the event a title.')).toBeOnTheScreen()
    expect(said).toHaveBeenCalledWith('Give the event a title.')
    expect(create).not.toHaveBeenCalled()

    await type('Title', 'Tea')
    expect(screen.queryByText('Give the event a title.')).toBeNull()
  })

  it('sends one event for two taps, and is not closed or changed on its way', async () => {
    create.mockReturnValue(new Promise(() => undefined))
    await show()
    await type('Title', 'Tea')
    const add = button('Add event')
    await act(async () => {
      await Promise.all([fireEvent.press(add), fireEvent.press(add)])
    })
    await pass()
    await type('Title', 'Coffee')
    await press('Close')

    expect(create).toHaveBeenCalledTimes(1)
    expect(button('Saving')).toBeBusy()
    expect(field('Title')).toHaveProp('value', 'Tea')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard this event?')).toBeNull()
  })

  it('takes another length', async () => {
    await show()
    await press('Length, 45 min')
    expect(radio('45 min')).toBeChecked()
    await press('1 hr 30 min', 'radio')

    expect(button('Length, 1 hr 30 min')).toBeOnTheScreen()
    expect(onPropose).toHaveBeenLastCalledWith(expect.objectContaining({ endAt: at('20:00') }))
  })
})

describe('the proposed event', () => {
  it('is told at first and with each new title and time, and not otherwise', async () => {
    await show()
    const time = { startAt: at('18:30'), endAt: at('19:15'), allDay: false }
    expect(onPropose.mock.calls).toEqual([[{ title: '', ...time }]])

    await type('Title', 'Tea')
    expect(onPropose).toHaveBeenLastCalledWith({ title: 'Tea', ...time })
    await press('Fixed', 'radio')
    await press('Can move', 'radio')
    expect(radio('Can move')).toBeChecked()
    expect(onPropose).toHaveBeenCalledTimes(2)
  })

  it('is none while an event is edited', async () => {
    await show({ kind: 'edit', event: await held() })
    await type('Title', 'Tea')
    expect(onPropose).not.toHaveBeenCalled()
  })
})

describe('the day and the time', () => {
  it('are picked in the sheet, and the end moves along', async () => {
    await show()
    await press('Starts, Tue, 6:30 PM')
    expect(radio('6 PM')).toBeChecked()
    expect(radio('30')).toBeChecked()
    expect(button('Tuesday, January 5, today')).toBeSelected()

    await press('9 PM', 'radio')
    await press('AM', 'radio')
    await press('15', 'radio')
    await press('Wednesday, January 6')
    await press('Done')

    expect(button('Starts, Wed, 9:15 AM')).toBeOnTheScreen()
    expect(onPropose).toHaveBeenLastCalledWith({
      title: '',
      startAt: at('09:15', TOMORROW),
      endAt: at('10:00', TOMORROW),
      allDay: false,
    })
  })

  it('have 24 hours where the person has a 24 hour clock', async () => {
    await show(NEW, true)
    await press('Starts, Tue, 18:30')
    expect(screen.queryByRole('radio', { name: 'PM' })).toBeNull()
    await press('0:00', 'radio')
    await press('Done')

    expect(button('Starts, Tue, 0:30')).toBeOnTheScreen()
  })

  it('of the end can be past midnight', async () => {
    await show()
    await press('More')
    await press('Ends, Tue, 7:15 PM')
    await press('12 PM', 'radio')
    await press('AM', 'radio')
    await press('Done')

    expect(button('Ends, Wed, 12:15 AM')).toBeOnTheScreen()
  })

  it('refuse an end before the start', async () => {
    await show()
    await type('Title', 'Tea')
    await press('More')
    await press('Ends, Tue, 7:15 PM')
    await press('Monday, January 4')
    await press('Done')
    await press('Add event')

    expect(screen.getByText('The end must be after the start.')).toBeOnTheScreen()
    expect(create).not.toHaveBeenCalled()
  })

  it('of an all-day event are days alone, and come back as they were', async () => {
    await show()
    await press('Length, 45 min')
    await press('2 hr', 'radio')
    await press('More')
    await press('All day', 'switch')
    expect(screen.getByRole('switch', { name: 'All day' })).toBeChecked()
    await press('Ends, Tue')
    expect(screen.queryByRole('radio')).toBeNull()
    await press('Thursday, January 7')
    await press('Done')

    expect(onPropose).toHaveBeenLastCalledWith({
      title: '',
      startAt: at('00:00'),
      endAt: at('23:59', '2027-01-07'),
      allDay: true,
    })

    await type('Title', 'Fair')
    await type('Notes', 'Tickets')
    await press('All day', 'switch')
    expect(field('Title')).toHaveProp('value', 'Fair')
    expect(field('Notes')).toHaveProp('value', 'Tickets')
    expect(button('Starts, Tue, 6:30 PM')).toBeOnTheScreen()
    expect(button('Ends, Tue, 8:30 PM')).toBeOnTheScreen()
  })

  it('of an event without an end can be given one', async () => {
    const event = { ...(await held()), endAt: null }
    jest.spyOn(source, 'getEvent').mockResolvedValue({ ok: true, data: event })
    await show({ kind: 'edit', event })
    await press('Ends, Not set')
    expect(radio('6 PM')).toBeChecked()
    await press('7 PM', 'radio')
    await press('Done')

    expect(button('Ends, Tue, 7:15 PM')).toBeOnTheScreen()
  })

  it('of an event without any can be given one', async () => {
    const event = { ...(await held()), startAt: null, endAt: null }
    jest.spyOn(source, 'getEvent').mockResolvedValue({ ok: true, data: event })
    await show({ kind: 'edit', event })
    await press('Starts, Not set')
    await press('6 PM', 'radio')
    await press('Done')

    expect(button('Starts, Tue, 6:00 PM')).toBeOnTheScreen()
    expect(button('Ends, Tue, 6:45 PM')).toBeOnTheScreen()
  })
})

describe('the full form', () => {
  it('sends all its fields', async () => {
    await show()
    await type('Title', 'Pottery')
    await press('More')
    expect(field('Title')).toHaveProp('value', 'Pottery')
    await type('Location', ' Mill Lane ')
    await type('Notes', 'Bring an apron')
    await press('Teal', 'radio')
    await press('Fixed', 'radio')
    await press('Add event')

    expect(await stored(create.mock.calls[0]![0].id)).toMatchObject({
      title: 'Pottery',
      location: 'Mill Lane',
      description: 'Bring an apron',
      color: 'teal',
      fixed: true,
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('has the fourteen colors and the default one', async () => {
    await show()
    await press('More')
    expect(radio('Default')).toBeChecked()
    // With "Can move" and "Fixed".
    expect(screen.getAllByRole('radio')).toHaveLength(17)
    await press('Rose', 'radio')
    await press('Default', 'radio')
    expect(radio('Rose')).not.toBeChecked()
  })

  it('does not add the event under the second half of the tap on More', async () => {
    await show()
    await type('Title', 'Tea')
    await pass()
    await fireEvent.press(button('More'))
    await fireEvent.press(button('Add event'))
    await pass()

    expect(create).not.toHaveBeenCalled()
  })

  it('shows an event as it is, and has its notes only once they are known', async () => {
    const { description: _description, ...event } = await held({
      location: 'Oak Street',
      description: 'Ring twice',
      color: 'teal',
      fixed: true,
    })
    const getEvent = jest.spyOn(source, 'getEvent').mockResolvedValue(OFFLINE)
    const view = await show({ kind: 'edit', event })
    expect(field('Title')).toHaveProp('value', 'Library')
    expect(field('Location')).toHaveProp('value', 'Oak Street')
    expect(radio('Teal')).toBeChecked()
    expect(radio('Fixed')).toBeChecked()
    expect(screen.queryByLabelText('Notes')).toBeNull()
    await view.unmount()

    getEvent.mockRestore()
    await show({ kind: 'edit', event })
    expect(field('Notes')).toHaveProp('value', 'Ring twice')
    expect(screen.queryByText(/changed somewhere else/)).toBeNull()
  })
})

describe('an event that could not be added', () => {
  it('stays as typed, and is sent again just so', async () => {
    create.mockResolvedValueOnce(OFFLINE)
    await show()
    await type('Title', 'Tea')
    await press('Add event')

    const text = /^There is no connection, so the event may not be saved/
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(said).toHaveBeenCalledWith(expect.stringMatching(text))
    expect(field('Title')).toHaveProp('value', 'Tea')
    expect(onSaved).not.toHaveBeenCalled()

    await press('Try again')
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0])
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(edit).not.toHaveBeenCalled()
  })

  it('and was typed on since: the rest is sent as a change', async () => {
    const real = create.getMockImplementation()!
    create.mockImplementationOnce(async (request) => {
      await real(request)
      return OFFLINE
    })
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    await type('Title', 'Green tea')
    await press('Try again')

    const [[first], [second]] = create.mock.calls as [[CreateEventRequest], [CreateEventRequest]]
    expect(second.id).toBe(first.id)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledWith(first.id, {
      scope: 'event',
      timeSeen: { startAt: at('18:30'), endAt: at('19:15'), allDay: false },
      title: 'Green tea',
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ title: 'Green tea' }))
  })

  it.each([
    ['nothing was typed since', null],
    ['a title was typed since', 'Green tea'],
  ])('but was, and then moved somewhere else, stays there: %s', async (_what, title) => {
    const real = create.getMockImplementation()!
    create.mockImplementationOnce(async (request) => {
      const answer = await real(request)
      if (answer.ok) await moveElsewhere(answer.data.event)
      return OFFLINE
    })
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    if (title !== null) await type('Title', title)
    await press('Try again')

    const timeSeen = { startAt: at('19:00'), endAt: at('20:00'), allDay: false }
    expect(edit.mock.calls.map(([, request]) => request)).toEqual(
      title === null ? [] : [{ scope: 'event', timeSeen, title }],
    )
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ title: title ?? 'Tea', startAt: at('19:00') }),
    )
  })

  it('and goes back to what was typed first when a later try was the one saved', async () => {
    const real = create.getMockImplementation()!
    create.mockResolvedValueOnce(OFFLINE).mockImplementationOnce(async (request) => {
      await real(request)
      return OFFLINE
    })
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    await type('Title', 'Green tea')
    await press('Try again')
    await type('Title', 'Tea')
    await press('Try again')

    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ title: 'Tea' }))
  })

  it('and whose rest is not saved either becomes an event being edited', async () => {
    const real = create.getMockImplementation()!
    create.mockImplementationOnce(async (request) => {
      await real(request)
      return OFFLINE
    })
    edit.mockResolvedValueOnce(OFFLINE)
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    await type('Title', 'Green tea')
    await press('Try again')
    await closeQuestion()

    expect(onClose).not.toHaveBeenCalled()
    expect(field('Title')).toHaveProp('value', 'Green tea')
    await press('Save')
    expect(create).toHaveBeenCalledTimes(2)
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ title: 'Green tea' }))
  })

  it('says why, and keeps its id when that is not at fault', async () => {
    create.mockResolvedValueOnce(refused('invalid_request'))
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    expect(onSaved).not.toHaveBeenCalled()
    expect(field('Title')).toHaveProp('value', 'Tea')
    await press('Add event')

    expect(create.mock.calls[1]).toEqual(create.mock.calls[0])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('gets a new id once the server says it can not use that one', async () => {
    create.mockResolvedValueOnce(refused('not_saved'))
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    expect(screen.getByText('The event could not be saved. Please try again.')).toBeOnTheScreen()
    await press('Add event')

    const [[first], [second]] = create.mock.calls as [[CreateEventRequest], [CreateEventRequest]]
    expect(second).toEqual({ ...first, id: expect.any(String) as string })
    expect(second.id).not.toBe(first.id)
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('reaches nobody once the person has left or signed out', async () => {
    let answer: (value: ApiResult<never>) => void = () => undefined
    create.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { unmount } = await show()
    await type('Title', 'Tea')
    await press('Add event')
    said.mockClear()
    await unmount()
    answer(OFFLINE)
    await pass()

    expect(create).toHaveBeenCalledTimes(1)
    expect(said).not.toHaveBeenCalled()
  })
})

describe('editing', () => {
  it('sends only what changed', async () => {
    await show({ kind: 'edit', event: await held({ location: 'Mill Lane' }) })
    await type('Title', 'Clay')
    await press('Save')

    expect(edit.mock.calls).toEqual([
      [
        LIBRARY,
        {
          scope: 'event',
          timeSeen: { startAt: at('17:30'), endAt: at('18:30'), allDay: false },
          title: 'Clay',
        },
      ],
    ])
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ title: 'Clay' }))
    expect(create).not.toHaveBeenCalled()
  })

  it('sends nothing when nothing changed, and closes', async () => {
    await show({ kind: 'edit', event: await held() })
    await press('Save')

    expect(edit).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('sends nothing without a title', async () => {
    await show({ kind: 'edit', event: await held() })
    await type('Title', ' ')
    await press('Save')

    expect(screen.getByText('Give the event a title.')).toBeOnTheScreen()
    expect(edit).not.toHaveBeenCalled()
  })

  it('asks before a fixed event changes, in the same sheet, and goes back to the form', async () => {
    await show({ kind: 'edit', event: await held({ fixed: true }) })
    await type('Title', 'Clay')
    await press('Save')
    expect(screen.getByText('This event is fixed. Change it anyway?')).toBeOnTheScreen()
    expect(screen.queryByLabelText('Title')).toBeNull()

    await back()
    expect(field('Title')).toHaveProp('value', 'Clay')
    expect(onClose).not.toHaveBeenCalled()

    await press('Save')
    await press('Change it')
    expect(edit.mock.calls[0]?.[1]).toMatchObject({ title: 'Clay', allowFixed: true })
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('shows that it is on its way in the form', async () => {
    edit.mockReturnValue(new Promise(() => undefined))
    await show({ kind: 'edit', event: await held() })
    await type('Title', 'Clay')
    await press('Save')
    await press('All day', 'switch')

    expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
    expect(button('Saving')).toBeBusy()
    expect(field('Title')).toHaveProp('value', 'Clay')
  })

  it('keeps what was typed when nobody answered', async () => {
    edit.mockResolvedValueOnce(OFFLINE)
    await show({ kind: 'edit', event: await held() })
    await type('Title', 'Clay')
    await press('Save')
    await press('Try again')

    expect(edit.mock.calls[1]).toEqual(edit.mock.calls[0])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('goes on from the event as it is when its time was changed elsewhere', async () => {
    const event = await held()
    await show({ kind: 'edit', event })
    await type('Title', 'Clay')
    await moveElsewhere(event)
    await press('Save')

    expect(screen.getByText('This event was changed somewhere else')).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 7:00 to 8:00 PM now.')).toBeOnTheScreen()
    expect(onSaved).not.toHaveBeenCalled()
    await closeQuestion()

    expect(field('Title')).toHaveProp('value', 'Clay')
    expect(button('Starts, Tue, 7:00 PM')).toBeOnTheScreen()
    edit.mockClear()
    await press('Save')
    expect(edit.mock.calls).toEqual([
      [
        LIBRARY,
        {
          scope: 'event',
          timeSeen: { startAt: at('19:00'), endAt: at('20:00'), allDay: false },
          title: 'Clay',
        },
      ],
    ])
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Clay', startAt: at('19:00') }),
    )
  })

  it('takes the new state of an event that is loaded again meanwhile, and says so', async () => {
    const event = await held()
    await moveElsewhere(event)
    // Its details were opened before that; the load comes in under the form.
    await render(editor({ kind: 'edit', event }, false))
    await type('Title', 'Clay')
    await pass()

    expect(field('Title')).toHaveProp('value', 'Clay')
    expect(button('Starts, Tue, 7:00 PM')).toBeOnTheScreen()
    expect(
      screen.getByText(
        'This event was changed somewhere else. It is on Tuesday, January 5, 7:00 to 8:00 PM now.',
      ),
    ).toBeOnTheScreen()
  })

  it('says so as well when that came in under a question', async () => {
    const event = await held({ fixed: true })
    const now = { ...event, startAt: at('19:00'), endAt: at('20:00') }
    let arrive = (): void => undefined
    jest
      .spyOn(source, 'getEvent')
      .mockImplementation(
        () => new Promise((resolve) => (arrive = () => resolve({ ok: true, data: now }))),
      )
    await show({ kind: 'edit', event })
    await type('Title', 'Clay')
    await press('Save')
    arrive()
    await pass()
    await back()

    expect(screen.getByText(/^This event was changed somewhere else/)).toBeOnTheScreen()
  })

  it('says nothing of a change that was saved and whose answer was lost', async () => {
    const event = await held()
    const real = edit.getMockImplementation()!
    edit.mockImplementationOnce(async (...request) => {
      await real(...request)
      return OFFLINE
    })
    await show({ kind: 'edit', event })
    await type('Title', 'Clay')
    const load = source.getEvent
    let arrive = (): void => undefined
    const until = new Promise<void>((resolve) => {
      arrive = resolve
    })
    const getEvent = jest.spyOn(source, 'getEvent').mockImplementation(async (id) => {
      await until
      return load(id)
    })
    await press('Save')
    await closeQuestion()
    arrive()
    await pass()

    expect(getEvent).toHaveBeenCalled()
    expect(field('Title')).toHaveProp('value', 'Clay')
    expect(screen.queryByText(/changed somewhere else/)).toBeNull()
  })

  it('leaves what is typed alone when the event is loaded as it was', async () => {
    const event = await held()
    await render(editor({ kind: 'edit', event }, false))
    await type('Location', 'Mill ')
    await type('Location', '')
    await type('Notes', ' ')
    await pass()

    expect(field('Notes')).toHaveProp('value', ' ')
    expect(screen.queryByText(/changed somewhere else/)).toBeNull()
  })
})

describe('leaving', () => {
  it.each([
    ['the button', () => fireEvent.press(button('Close'))],
    ['a tap beside it', () => fireEvent.press(screen.getByTestId('sheet-backdrop', HIDDEN))],
    ["the phone's back", back],
  ])('by %s closes when nothing was entered', async (_way, leave) => {
    await show()
    await leave()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks first when something was entered', async () => {
    await show()
    await type('Title', 'Tea')
    await back()
    expect(screen.getByText('Discard this event?')).toBeOnTheScreen()
    expect(screen.queryByText(/may have been saved/)).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    await press('Keep editing')
    expect(field('Title')).toHaveProp('value', 'Tea')
    // The keyboard stays away now: the person was not typing.
    expect(field('Title')).toHaveProp('autoFocus', false)

    await back()
    await press('Discard')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(create).not.toHaveBeenCalled()
  })

  it('does not discard under the second half of a double tap', async () => {
    await show()
    await type('Title', 'Tea')
    await back()
    await fireEvent.press(button('Discard'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('says that an event nobody answered for may be there', async () => {
    create.mockResolvedValue(OFFLINE)
    await show()
    await type('Title', 'Tea')
    await press('Add event')
    await back()

    expect(
      screen.getByText('It may have been saved already. Then it stays in your calendar.'),
    ).toBeOnTheScreen()
  })

  it('asks about the changes of an event that is there', async () => {
    await show({ kind: 'edit', event: await held() })
    await type('Title', 'Clay')
    await back()
    expect(screen.getByText('Discard your changes?')).toBeOnTheScreen()
  })

  it('goes back from the time to the form first', async () => {
    await show()
    await press('Starts, Tue, 6:30 PM')
    await back()

    expect(field('Title')).toBeOnTheScreen()
    expect(onClose).not.toHaveBeenCalled()
  })
})
