import 'react-native-gesture-handler/jestSetup'
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { focusManager, onlineManager } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import { AccessibilityInfo } from 'react-native'
import { createGestureController } from 'react-native-gesture-handler/jest-utils'

import { friendsNotAsked } from '@/data/testing'
import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from '@/data/source'
import { noCy } from '@/data/testing-cy'
import { createDemoSource } from '@/demo/demo-source'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Schedule, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { setEventToOpen, useEventToOpen } from '@/features/reminders/event-to-open'

import { CalendarTab } from './CalendarTab'
import { SIZES } from './sizes'
import { at, makeEvent, TODAY } from './testing'

let mockIds = 0
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${String((mockIds += 1))}` }))
jest.mock('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}))
let mockFocused = true
jest.mock('expo-router', () => ({
  router: { navigate: jest.fn() },
  useIsFocused: () => mockFocused,
}))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))
jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const HOUR = SIZES.day.hour
const HIDDEN = { includeHiddenElements: true }
const SWIM = makeEvent('Swim', at('13:00'), at('14:00'))
const READ = makeEvent('Read', at('15:00'), at('16:00'))
const OFFLINE: ApiResult<never> = { ok: false, error: { kind: 'offline' } }

const NOT_SAVED = 'The move of “Swim” was not saved'
const CHANGED = '“Swim” was changed somewhere else'
const GONE = '“Swim” is not there any more'
/** Past the second look at an event that was found at its old time. */
const SECOND_LOOK = 31_500

const detailOf = (event: ScheduleEvent): EventDetail => ({
  ...event,
  description: `About ${event.title}`,
  plan: null,
})
const saved = (event: EventDetail) => ({ ok: true, data: { outcome: 'saved', event } }) as const
const refused = (code: ApiFailure['code'], event?: EventDetail): ApiResult<never> => ({
  ok: false,
  error: { kind: 'refused', status: 409, ...(code && { code }), ...(event && { event }) },
})

/** What the made-up server holds. */
let events: readonly ScheduleEvent[]
let source: jest.Mocked<CybondSource>
let say: jest.SpiedFunction<typeof AccessibilityInfo.announceForAccessibility>

function put(event: EventDetail): void {
  const startAt = event.startAt!
  const listed = { ...event, startAt, localDate: localDateOf(startAt, 'UTC') }
  events = [...events.filter(({ id }) => id !== event.id), listed]
}

function makeSource(): jest.Mocked<CybondSource> {
  const none = async (): Promise<ApiResult<never>> => refused(undefined)
  return {
    getProfile: jest.fn(none),
    getHabits: jest.fn(none),
    getSchedule: jest.fn(async ({ from, to }: ScheduleQuery): Promise<ApiResult<Schedule>> => ({
      ok: true,
      data: {
        timeZone: 'UTC',
        from,
        to,
        events: events.filter(({ localDate }) => localDate >= from && localDate <= to),
        truncated: false,
      },
    })),
    getEvent: jest.fn(async (id: string): Promise<ApiResult<EventDetail>> => {
      const event = events.find((one) => one.id === id)
      return event === undefined ? refused('not_found') : { ok: true, data: detailOf(event) }
    }),
    saveCheckIn: jest.fn(),
    createEvent: jest.fn(async ({ id, title, startAt, endAt }) => {
      const event = detailOf(makeEvent(id, startAt, endAt, { title }))
      put(event)
      return saved(event) as never
    }),
    editEvent: jest.fn(async (id, { title, startAt, endAt }) => {
      const event = events.find((one) => one.id === id)!
      const changed = { ...event, ...(title && { title }), ...(startAt && { startAt, endAt }) }
      put(detailOf(changed))
      return saved(detailOf(changed)) as never
    }),
    deleteEvent: jest.fn<
      ReturnType<CybondSource['deleteEvent']>,
      Parameters<CybondSource['deleteEvent']>
    >(async (id) => {
      events = events.filter((event) => event.id !== id)
      return { ok: true, data: { outcome: 'deleted' } } as never
    }),
    ...friendsNotAsked,
    getSeriesDeletePreview: jest.fn(),
    cy: noCy,
  }
}

/** Longer than a double tap. */
const pass = (ms = 1_000): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

const app = (store: KeyValueStore, mode: 'demo' | 'live') => (
  <DataProvider mode={mode} makeSource={() => source} store={store}>
    <CalendarTab />
  </DataProvider>
)

async function open(view = 'day'): Promise<void> {
  const store = createMemoryStore()
  await store.setItem('cybond.calendar.view', view)
  await render(app(store, 'demo'))
  await pass()
}

/** Signed in, where a move is kept on the phone. */
async function openLive(store: KeyValueStore): Promise<void> {
  await render(app(store, 'live'))
  await pass()
}

/** The last one of that name: a sheet comes after the screen it is over. */
const button = (name: string | RegExp) => screen.getAllByRole('button', { name }).at(-1)!
const press = async (name: string | RegExp): Promise<void> => {
  await fireEvent.press(button(name))
  await pass()
}
const type = (title: string) => fireEvent.changeText(screen.getByLabelText('Title'), title)
const details = (title: string) => screen.queryByRole('header', { name: title })
const block = (title: string) => screen.queryByRole('button', { name: new RegExp(`^${title}`) })
const proposed = () => screen.queryByTestId('proposed-event', HIDDEN)

async function tapEmpty(day: string, nativeEvent: object): Promise<void> {
  await fireEvent.press(screen.getByTestId(`empty ${day}`, HIDDEN), { nativeEvent })
  await pass()
}

/** Opens the form of an event, and has it start at that full hour. */
async function startAt(title: string, start: string, hour: string): Promise<void> {
  await press(new RegExp(`^${title}`))
  await press('Edit')
  await press(`Starts, Tue, ${start}`)
  await fireEvent.press(screen.getByRole('radio', { name: hour }))
  await press('Done')
}
/** Holds an event of today and lets it go that many hours later. */
async function drag(id: string, hours: number): Promise<void> {
  const down = { x: 20, y: 5, absoluteX: 200, absoluteY: 300, numberOfPointers: 1 }
  const there = { ...down, y: 5 + hours * HOUR, absoluteY: 300 + hours * HOUR }
  await act(async () => {
    const gesture = createGestureController(`drag ${id} ${TODAY}`)
    gesture.begin(down)
    gesture.activate(down)
    gesture.update(there)
    gesture.end(there)
  })
  await act(() => jest.advanceTimersByTimeAsync(0))
}
const modals = () => screen.container.queryAll(({ type }) => type === 'Modal')
const standsAt = (title: string, time: string): boolean =>
  screen.queryByRole('button', { name: new RegExp(`^${title}, .*${time}`) }) !== null

/** `lost`: written, and nobody hears of it. */
type Answer = ApiResult<never> | 'save' | 'lost'

/** Answers of the server that wait until the test gives them. */
function holdEdits(): ((answer: Answer) => Promise<void>)[] {
  const answers: ((answer: Answer) => Promise<void>)[] = []
  const real = source.editEvent.getMockImplementation()!
  source.editEvent.mockImplementation(
    (id, request) =>
      new Promise((resolve) => {
        answers.push(async (answer) => {
          const isWritten = answer === 'save' || answer === 'lost'
          const written = isWritten ? await real(id, request) : answer
          resolve(answer === 'lost' ? OFFLINE : written)
          await pass()
        })
      }),
  )
  return answers
}

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('12:05')) })
  mockIds = 0
  mockFocused = true
  events = [SWIM, READ]
  source = makeSource()
  say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockReturnValue(undefined)
})
afterEach(() => {
  jest.useRealTimers()
})

describe('a new event', () => {
  it('starts with the plus at the next quarter of an hour, and shows in the grid once saved', async () => {
    await open()
    await press('Add event')
    expect(proposed()).toHaveStyle({ top: 12.25 * HOUR })
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      title: 'Water the plants',
      startAt: at('12:15'),
      endAt: at('13:00'),
    })
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(proposed()).toBeNull()
    expect(block('Water the plants')).toBeOnTheScreen()
  })

  it('is on the day on show, also in the agenda', async () => {
    await open('agenda')
    await press(/^Next/)
    await press('Add event')
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      startAt: at('12:15', '2027-01-12'),
    })
  })

  it.each([
    ['phone', { locationY: 17.4 * HOUR }],
    ['browser', { locationY: undefined, offsetY: 17.4 * HOUR }],
  ])('starts at the day and quarter hour tapped in a %s', async (_name, touch) => {
    await open('three-days')
    const hour = SIZES['three-days'].hour
    const key = 'offsetY' in touch ? 'offsetY' : 'locationY'
    await tapEmpty('2027-01-06', { ...touch, [key]: 17.4 * hour })
    await type('Water the plants')
    await press('Add event')

    expect(source.createEvent.mock.calls[0]?.[0]).toMatchObject({
      startAt: at('17:15', '2027-01-06'),
    })
  })

  it('stands in the grid with its title and time, and goes when the sheet is closed', async () => {
    await open()
    await tapEmpty(TODAY, { locationY: 17 * HOUR })
    expect(proposed()).toHaveTextContent('New event5:00 to 5:45 PM')
    await type('Water the plants')
    expect(proposed()).toHaveTextContent('Water the plants5:00 to 5:45 PM')

    // With the title empty again there is nothing to lose, so nothing is asked.
    await type('')
    await press('Close')

    expect(proposed()).toBeNull()
    expect(source.createEvent).not.toHaveBeenCalled()
  })
})

describe('an event that is open', () => {
  it('is edited, and shows what it is then', async () => {
    await open()
    await press(/^Swim/)
    await press('Edit')
    await type('Laps')
    await press('Save')

    expect(source.editEvent.mock.calls[0]?.[1]).toMatchObject({ title: 'Laps' })
    expect(details('Laps')).toBeOnTheScreen()
  })

  it('takes the calendar along to a week that was never loaded', async () => {
    const later = { startAt: at('13:00', '2027-02-02'), endAt: at('14:00', '2027-02-02') }
    await open()
    await press(/^Swim/)
    await press('Edit')
    source.editEvent.mockImplementation(async () => {
      put(detailOf({ ...SWIM, ...later, title: 'Laps' }))
      return saved(detailOf({ ...SWIM, ...later, title: 'Laps' }))
    })
    await type('Laps')
    await press('Save')

    expect(details('Laps')).toBeOnTheScreen()
    expect(screen.getByText('Tuesday, February 2')).toBeOnTheScreen()
    await press('Close')
    expect(button('February 2027, choose a date')).toBeOnTheScreen()
    expect(block('Laps')).toBeOnTheScreen()
  })

  it('closes when it is saved with no time left', async () => {
    source.editEvent.mockResolvedValue(saved({ ...detailOf(SWIM), startAt: null, endAt: null }))
    await open()
    await press(/^Swim/)
    await press('Edit')
    await type('Laps')
    await press('Save')

    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(details('Swim')).toBeNull()
  })

  it('goes back to its details when the editor is closed', async () => {
    await open()
    await press(/^Swim/)
    await press('Edit')
    await press('Close')

    expect(details('Swim')).toBeOnTheScreen()
  })

  it('is deleted after a yes, which closes it and is said', async () => {
    await open()
    await press(/^Swim/)
    await press('Delete')
    expect(source.deleteEvent).not.toHaveBeenCalled()
    await press('Delete event')

    expect(details('Swim')).toBeNull()
    expect(block('Swim')).toBeNull()
    expect(say).toHaveBeenCalledWith('Event deleted')
  })

  it('stays open when the delete is cancelled', async () => {
    await open()
    await press(/^Swim/)
    await press('Delete')
    await press('Cancel')

    expect(details('Swim')).toBeOnTheScreen()
    expect(source.deleteEvent).not.toHaveBeenCalled()
  })

  it('says without a connection that nothing is known to be deleted', async () => {
    source.deleteEvent.mockResolvedValue(OFFLINE)
    await open()
    await press(/^Swim/)
    await press('Delete')
    await press('Delete event')

    expect(screen.getByText(/There is no connection, so the event may still/)).toBeOnTheScreen()
    await press('Close')
    expect(details('Swim')).toBeOnTheScreen()
  })

  it('has neither button before it is loaded', async () => {
    source.getEvent.mockReturnValue(new Promise(() => undefined))
    await open()
    await press(/^Swim/)

    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('that did not load can still be deleted', async () => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind: 'server' } })
    await open()
    await press(/^Swim/)
    await pass(60_000)
    await press('Delete')
    await press('Delete event')

    expect(source.deleteEvent).toHaveBeenCalledWith('Swim', { scope: 'event' })
    expect(block('Swim')).toBeNull()
  })

  it('keeps its buttons while a load that failed is tried again, which starts once', async () => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind: 'server' } })
    await open()
    await press(/^Swim/)
    await pass(60_000)
    let answer: (value: ApiResult<EventDetail>) => void = () => undefined
    source.getEvent.mockClear()
    source.getEvent.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await press('Edit')

    expect(screen.getByText(/did not load/)).toBeOnTheScreen()
    await press('Edit')
    expect(source.getEvent).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(button('Delete')).toBeOnTheScreen()

    await act(async () => answer({ ok: true, data: detailOf(SWIM) }))
    await pass()
    expect(screen.queryByText(/did not load/)).toBeNull()
    await press('Edit')
    expect(screen.getByDisplayValue('Swim')).toBeOnTheScreen()
  })

  it.each([
    ['offline', 'There is no connection, so this event can’t be edited now.'],
    ['server', 'This event did not load, so it can’t be edited now.'],
  ] as const)('that did not load (%s) says so to an edit, and tries again', async (kind, text) => {
    source.getEvent.mockResolvedValue({ ok: false, error: { kind } })
    await open()
    await press(/^Swim/)
    // Until its tries are over it is still loading.
    await pass(60_000)
    const asked = source.getEvent.mock.calls.length
    await press('Edit')

    expect(screen.queryByLabelText('Title')).toBeNull()
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(source.getEvent.mock.calls.length).toBeGreaterThan(asked)
    await pass(60_000)
    expect(button('Delete')).toBeOnTheScreen()
  })
})

describe('an event whose time is changed in its form', () => {
  it('stands at its new time, as long as it was', async () => {
    await open()
    await startAt('Swim', '1:00 PM', '5 PM')
    await press('Save')

    const seen = { startAt: SWIM.startAt, endAt: SWIM.endAt, allDay: false }
    const time = { startAt: at('17:00'), endAt: at('18:00') }
    expect(source.editEvent.mock.calls).toEqual([
      ['Swim', { scope: 'event', timeSeen: seen, ...time }],
    ])
    await press('Close')
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('takes the later sessions of its series along when "All in series" is answered', async () => {
    const demo = createDemoSource({ now: () => new Date(at('12:05')), timeZone: 'UTC' })
    source = demo as jest.Mocked<CybondSource>
    const title = 'Strength at home'
    const times = async (): Promise<readonly string[]> => {
      const answer = await demo.getSchedule({ from: '2027-01-03', to: '2027-01-09' })
      if (!answer.ok) throw new Error('refused')
      const found = answer.data.events.filter((event) => event.title === title)
      return found.map((event) => event.startAt)
    }
    const days = ['2027-01-03', '2027-01-05', '2027-01-07', '2027-01-09'] as const
    expect(await times()).toEqual(days.map((day) => at('17:30', day)))
    await open()
    await startAt(title, '5:30 PM', '6 PM')
    await press('Save')
    expect(screen.getByText('Change this event or all in the series?')).toBeOnTheScreen()
    await press('All in series')

    const [past, ...others] = days
    expect(await times()).toEqual([at('17:30', past), ...others.map((day) => at('18:30', day))])
    await press('Close')
    expect(standsAt(title, '6:30 to 7:30 PM')).toBe(true)
    await press(/^Next/)
    await press(/^Next/)
    expect(standsAt(title, '6:30 to 7:30 PM')).toBe(true)
  })
})

describe.each([
  ['edit', 'Your change was not saved.'],
  ['delete', 'It was not deleted.'],
])('an event that was changed or deleted somewhere else, on %s', (way, line) => {
  const send = async (): Promise<void> => {
    if (way === 'edit') {
      await startAt('Swim', '1:00 PM', '5 PM')
      await press('Save')
    } else {
      await press(/^Swim/)
      await press('Delete')
      await press('Delete event')
    }
  }
  /** Another device was first, by the time the server is asked. */
  const beforeThat = (happened: () => ApiResult<never>): void => {
    source.editEvent.mockImplementationOnce(async () => happened())
    source.deleteEvent.mockImplementationOnce(async () => happened())
  }

  it('stands at its new time', async () => {
    const now = detailOf({ ...SWIM, startAt: at('20:00'), endAt: at('21:00') })
    await open()
    beforeThat(() => {
      put(now)
      return refused('event_changed', now)
    })
    await send()

    expect(screen.getByText('This event was changed somewhere else')).toBeOnTheScreen()
    expect(screen.getByText(line)).toBeOnTheScreen()
    expect(standsAt('Swim', '8:00 to 9:00 PM')).toBe(true)
  })

  it('leaves the calendar when it is gone', async () => {
    await open()
    beforeThat(() => {
      events = []
      return refused('not_found')
    })
    await send()

    expect(block('Swim')).toBeNull()
    // Gone is what a delete wanted.
    if (way === 'delete') expect(say).toHaveBeenCalledWith('Event deleted')
    else expect(screen.getByText('This event is not there any more.')).toBeOnTheScreen()
  })
})

it('asks and answers in the modal the event is open in', async () => {
  await open()
  await press(/^Swim/)
  const [modal, ...others] = modals()
  expect(others).toEqual([])
  source.deleteEvent.mockResolvedValueOnce(OFFLINE)
  await press('Delete')
  expect(modals()).toHaveLength(1)
  expect(modals()[0]).toBe(modal)
  await press('Delete event')
  expect(button('Try again')).toBeOnTheScreen()
  expect(modals()).toHaveLength(1)
  expect(modals()[0]).toBe(modal)
})

describe('a session of a series that was dropped', () => {
  it('takes this and the later sessions along when "All in series" is answered', async () => {
    const demo = createDemoSource({ now: () => new Date(at('12:05')), timeZone: 'UTC' })
    source = demo as jest.Mocked<CybondSource>
    const title = 'Strength at home'
    const times = async (): Promise<readonly string[]> => {
      const answer = await demo.getSchedule({ from: '2027-01-03', to: '2027-01-09' })
      if (!answer.ok) throw new Error('refused')
      const found = answer.data.events.filter((event) => event.title === title)
      return found.map(({ startAt }) => startAt)
    }
    const listed = await demo.getSchedule({ from: TODAY, to: TODAY })
    const session = listed.ok && listed.data.events.find((event) => event.title === title)
    expect(await times()).toEqual(
      ['03', '05', '07', '09'].map((day) => at('17:30', `2027-01-${day}`)),
    )
    await open()
    await drag((session as ScheduleEvent).id, 1)
    await pass()
    await press('All in series')

    expect(await times()).toEqual([
      at('17:30', '2027-01-03'),
      ...['05', '07', '09'].map((day) => at('18:30', `2027-01-${day}`)),
    ])
    const moved = () => screen.getByRole('button', { name: /^Strength at home, .*6:30 to 7:30 PM/ })
    expect(moved()).toBeOnTheScreen()
    await press(/^Next/)
    await press(/^Next/)
    expect(moved()).toBeOnTheScreen()
  })
})

describe('an event that was dropped', () => {
  it('stays there while it is saved, and after', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)

    expect(source.editEvent.mock.calls[0]).toEqual([
      'Swim',
      {
        scope: 'event',
        timeSeen: { startAt: at('13:00'), endAt: at('14:00'), allDay: false },
        startAt: at('17:00'),
        endAt: at('18:00'),
      },
    ])
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await answers[0]!('save')
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('goes back when the question is cancelled', async () => {
    events = [{ ...SWIM, fixed: true }]
    await open()
    await drag('Swim', 4)
    await pass()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await press('Cancel')

    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    expect(source.editEvent).not.toHaveBeenCalled()
  })

  it.each([
    [
      'refused',
      () => refused('series_has_fixed'),
      [NOT_SAVED, 'Some events of this series are fixed, so nothing was moved.'],
    ],
    ['refused without a reason', () => refused(undefined), [NOT_SAVED]],
    [
      'changed elsewhere',
      () => refused('event_changed', detailOf({ ...SWIM, title: 'Laps' })),
      [CHANGED, 'It is on Tuesday, January 5, 1:00 to 2:00 PM now.', 'The move was not saved.'],
    ],
  ])('goes back at once when it is %s, before the answer is closed', async (_, answer, texts) => {
    source.editEvent.mockResolvedValue(answer())
    await open()
    await drag('Swim', 4)
    await pass()

    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    texts.forEach((text) => expect(screen.getByText(text)).toBeOnTheScreen())
    expect(screen.queryByText('The change was not saved.')).toBeNull()
    await press('Close')
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
  })

  it('stands there in every view and on another date while it is saved', async () => {
    holdEdits()
    await open()
    await drag('Swim', 4)
    for (const [view, time] of [
      ['3 days', '5:00 to 6:00 PM'],
      ['Agenda', '5:00 PM, 1 hr'],
      ['Day', '5:00 to 6:00 PM'],
    ] as const) {
      await fireEvent.press(screen.getByRole('radio', { name: view }))
      await pass()
      expect(standsAt('Swim', time)).toBe(true)
    }
    await press(/^Next/)
    expect(block('Swim')).toBeNull()
    await press(/^Previous/)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('opens at its new place while it is saved', async () => {
    holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/^Swim/)

    expect(details('Swim')).toBeOnTheScreen()
    expect(screen.getByText('5:00 to 6:00 PM')).toBeOnTheScreen()
  })

  it('asks in the same modal, once the month picker is closed', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/choose a date$/)
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)

    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    expect(screen.getByTestId('month-picker')).toBeOnTheScreen()
    const [modal, ...others] = modals()
    expect(others).toHaveLength(0)
    await press('Close')
    expect(screen.queryByTestId('month-picker')).toBeNull()
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
    expect(modals()).toEqual([modal])
    expect(modals()[0]).toBe(modal)
  })

  it('is told only once what is open by then is closed, and what was typed stays', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press('Add event')
    await type('Novel')
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)

    expect(screen.getByDisplayValue('Novel')).toBeOnTheScreen()
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    await type('')
    await press('Close')
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })
})

const saving = () => screen.queryByText('Saving')
const unsure = () => screen.queryByText('It isn’t known yet whether the move of “Swim” was saved.')
const BUSY = /still being saved or checked, so no event can be edited or deleted now/

/** Taps that come before anything is drawn again. */
async function tapAtOnce(...names: readonly string[]): Promise<void> {
  const taps = names.map((name) => button(name).props.onClick as (event: object) => void)
  await act(async () => taps.forEach((tap) => tap({})))
}

describe('while a move is not over', () => {
  it('no other event can be picked up, and a hold does not eat the next tap', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await drag('Read', 4)
    await drag('Swim', -4)
    expect(standsAt('Read', '3:00 to 4:00 PM')).toBe(true)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await press(/^Read/)
    expect(details('Read')).toBeOnTheScreen()
    await press('Close')
    await answers[0]!('save')
    expect(source.editEvent).toHaveBeenCalledTimes(1)

    await drag('Read', 4)
    expect(source.editEvent.mock.calls[1]?.[0]).toBe('Read')
  })

  it.each(['Swim', 'Read'])('%s can be read but not edited or deleted', async (title) => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press(new RegExp(`^${title}`))
    expect(details(title)).toBeOnTheScreen()
    expect(screen.getByText(BUSY)).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()

    await answers[0]!('save')
    expect(screen.queryByText(BUSY)).toBeNull()
    await press('Delete')
    await press('Delete event')
    expect(block(title)).toBeNull()
  })

  it('says "Saving" in every view, without a sheet', async () => {
    events = [{ ...SWIM, fixed: true }]
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    expect(saving()).toBeNull()
    await pass()
    await press('Change it')
    for (const name of ['3 days', 'Agenda', 'Day']) {
      await fireEvent.press(screen.getByRole('radio', { name }))
      expect(saving()).toBeOnTheScreen()
      expect(modals()).toHaveLength(0)
    }
    await answers[0]!('save')
    expect(saving()).toBeNull()
  })

  it('drops the move once when Cancel is tapped twice', async () => {
    events = [{ ...SWIM, fixed: true }]
    await open()
    await drag('Swim', 4)
    await pass()
    await tapAtOnce('Cancel', 'Cancel')
    await pass()
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    expect(source.editEvent).not.toHaveBeenCalled()
  })
})

describe('a move', () => {
  it('starts once when two events are dropped in one tick', async () => {
    holdEdits()
    await open()
    const down = { x: 20, y: 5, absoluteX: 200, absoluteY: 300, numberOfPointers: 1 }
    const there = { ...down, y: 5 + 4 * HOUR, absoluteY: 300 + 4 * HOUR }
    await act(async () => {
      for (const id of ['Swim', 'Read']) {
        const gesture = createGestureController(`drag ${id} ${TODAY}`)
        gesture.begin(down)
        gesture.activate(down)
        gesture.update(there)
        gesture.end(there)
      }
    })
    await pass()
    expect(source.editEvent.mock.calls.map(([id]) => id)).toEqual(['Swim'])
    expect(standsAt('Read', '3:00 to 4:00 PM')).toBe(true)
  })

  it('shows an answer that comes right after its question closed, in one modal', async () => {
    events = [{ ...SWIM, fixed: true }]
    source.editEvent.mockResolvedValue(refused('series_has_fixed'))
    await open()
    await drag('Swim', 4)
    await pass()
    await fireEvent.press(button('Change it'))
    await act(() => jest.advanceTimersByTimeAsync(0))
    expect(modals()).toHaveLength(0)
    await pass()
    expect(modals()).toHaveLength(1)
    await press('Close')
    await drag('Swim', 1)
    expect(standsAt('Swim', '2:00 to 3:00 PM')).toBe(true)
  })

  it('asks when the event became fixed meanwhile, and goes back when that is cancelled', async () => {
    source.editEvent.mockResolvedValue(refused('event_fixed'))
    await open()
    await drag('Swim', 4)
    await pass()
    expect(screen.getByText('This event is fixed. Change it anyway?')).toBeOnTheScreen()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await press('Cancel')
    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
  })

  it('that waits with its answer says so in the details of an event', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await press(/^Read/)
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)
    expect(screen.getByText(/^There is something to read about the move/)).toBeOnTheScreen()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    await press('Close')
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  it('that is sent already is not dropped by Cancel in the same tick', async () => {
    events = [{ ...SWIM, fixed: true }]
    holdEdits()
    await open()
    await drag('Swim', 4)
    await pass()
    await tapAtOnce('Change it', 'Cancel')
    await pass()
    expect(source.editEvent).toHaveBeenCalledTimes(1)
    expect(saving()).toBeOnTheScreen()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('is sent once more when Try again is tapped twice', async () => {
    source.editEvent.mockResolvedValueOnce(OFFLINE)
    await open()
    await drag('Swim', 4)
    await pass(SECOND_LOOK)
    await tapAtOnce('Try again', 'Try again')
    await pass()
    expect(source.editEvent).toHaveBeenCalledTimes(2)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it('stops nothing else: an event can be made meanwhile', async () => {
    holdEdits()
    await open()
    await drag('Swim', 4)
    await press('Add event')
    await type('Water the plants')
    await press('Add event')
    expect(block('Water the plants')).toBeOnTheScreen()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })
})

/** Pulls the calendar down. */
async function refresh(): Promise<void> {
  const { onRefresh } = (
    screen.getByTestId('calendar-grid').props.refreshControl as ReactElement<{
      onRefresh: () => void
    }>
  ).props
  await act(async () => onRefresh())
  await pass()
}

describe('a move that nobody answered', () => {
  const MOVED = detailOf({ ...SWIM, startAt: at('17:00'), endAt: at('18:00') })

  it('that was written stays where it was dropped, and nothing is said', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await answers[0]!('lost')

    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    expect(modals()).toHaveLength(0)
    await drag('Swim', -4)
    expect(source.editEvent.mock.calls[1]?.[1]).toMatchObject({
      timeSeen: { startAt: at('17:00') },
      startAt: at('13:00'),
    })
  })

  it.each<[string, ApiResult<never>]>([
    ['offline', OFFLINE],
    ['rate limited', { ok: false, error: { kind: 'rate_limited' } }],
  ])('that was not written (%s) goes back, and is asked anew by Try again', async (_, answer) => {
    source.editEvent.mockResolvedValueOnce(answer)
    await open()
    await drag('Swim', 4)
    await pass()
    expect(source.getEvent).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Checking')).toBeOnTheScreen()
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await drag('Read', 1)
    expect(source.editEvent).toHaveBeenCalledTimes(1)

    await pass(SECOND_LOOK)
    expect(source.getEvent).toHaveBeenCalledTimes(2)
    expect(standsAt('Swim', '1:00 to 2:00 PM')).toBe(true)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 1:00 to 2:00 PM now.')).toBeOnTheScreen()
    await press('Try again')

    expect(source.editEvent).toHaveBeenCalledTimes(2)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    expect(modals()).toHaveLength(0)
  })

  it('is asked anew by Try again of the event as it is by then', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    put(detailOf({ ...SWIM, seriesId: 'S', fixed: true }))
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)
    await press('Try again')
    await press('This event')
    await press('Change it')
    expect(source.editEvent.mock.calls[1]?.[1]).toMatchObject({ scope: 'event', allowFixed: true })
  })

  it('and landed between the two looks is saved, and nothing is said', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    put(MOVED)
    await pass(SECOND_LOOK)
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await drag('Read', 1)
    expect(source.editEvent).toHaveBeenCalledTimes(2)
  })

  it('is not known when the second look fails', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    source.getEvent.mockResolvedValue(OFFLINE)
    await pass(SECOND_LOOK)
    expect(unsure()).toBeOnTheScreen()
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
  })

  it.each([
    ['on show', () => pass(0), () => pass(0)],
    ['waiting behind the details of an event', () => press(/^Read/), () => press('Close')],
  ])('and landed while "was not saved" is %s takes that back', async (_, cover, uncover) => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await cover()
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)
    put(MOVED)
    await refresh()
    await uncover()
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await drag('Read', 1)
    expect(source.editEvent).toHaveBeenCalledTimes(2)
  })

  it('stays told while newer events show it at its old time', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)
    await refresh()
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  it('and was changed somewhere else says so, but not whether it was saved before', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    put(detailOf({ ...SWIM, startAt: at('20:00'), endAt: at('21:00') }))
    await answers[0]!(OFFLINE)

    expect(screen.getByText(CHANGED)).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 8:00 to 9:00 PM now.')).toBeOnTheScreen()
    expect(screen.queryByText(/not saved|not deleted/)).toBeNull()
    expect(standsAt('Swim', '8:00 to 9:00 PM')).toBe(true)
  })

  it('and is gone says so, and it is not shown any more', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    events = [READ]
    await answers[0]!(OFFLINE)

    expect(screen.getByText(GONE)).toBeOnTheScreen()
    expect(block('Swim')).toBeNull()
    await press('Close')
    expect(block('Swim')).toBeNull()
  })

  it.each([
    ['the button', () => press('Check again')],
    [
      'the connection',
      async () => {
        onlineManager.setOnline(false)
        onlineManager.setOnline(true)
      },
    ],
    [
      'the app in front',
      async () => {
        focusManager.setFocused(false)
        focusManager.setFocused(true)
      },
    ],
  ])('or looked up is not known, and is checked again by %s', async (_name, again) => {
    const answers = holdEdits()
    await open()
    source.getSchedule.mockResolvedValue(OFFLINE)
    source.getEvent.mockResolvedValue(OFFLINE)
    await drag('Swim', 4)
    await answers[0]!('lost')
    expect(unsure()).toBeOnTheScreen()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    const asked = source.getEvent.mock.calls.length
    await pass(600_000)
    expect(source.getEvent).toHaveBeenCalledTimes(asked)

    source.getEvent.mockResolvedValue({ ok: true, data: detailOf(events.at(-1)!) })
    await act(again)
    await pass()
    expect(unsure()).toBeNull()
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    expect(modals()).toHaveLength(0)
  })

  it('is looked up when newer events come, which may be without it', async () => {
    const answers = holdEdits()
    await open()
    source.getSchedule.mockResolvedValue(OFFLINE)
    source.getEvent.mockResolvedValue(OFFLINE)
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    expect(unsure()).toBeOnTheScreen()

    events = [READ]
    const real = makeSource()
    source.getSchedule.mockImplementation(real.getSchedule)
    source.getEvent.mockImplementation(real.getEvent)
    await refresh()
    expect(block('Swim')).toBeNull()
    expect(screen.getByText(GONE)).toBeOnTheScreen()
  })

  it.each([
    ['connection', () => onlineManager.setOnline(true)],
    ['app in front', () => focusManager.setFocused(true)],
  ])('is looked up once more when the %s came back during a check that failed', async (_, back) => {
    source.editEvent.mockResolvedValue(OFFLINE)
    const lookUps: ((answer: ApiResult<EventDetail>) => void)[] = []
    await open()
    source.getSchedule.mockResolvedValue(OFFLINE)
    source.getEvent.mockImplementation(() => new Promise((resolve) => lookUps.push(resolve)))
    await act(async () => {
      onlineManager.setOnline(false)
      focusManager.setFocused(false)
    })
    await drag('Swim', 4)
    await act(async () => back())
    expect(lookUps).toHaveLength(1)
    await act(async () => lookUps[0]!(OFFLINE))
    const asked = lookUps.length
    await act(async () => lookUps.at(-1)!(OFFLINE))
    await pass()
    await act(async () => {
      onlineManager.setOnline(true)
      focusManager.setFocused(undefined)
    })
    expect(asked).toBe(2)
    expect(unsure()).toBeOnTheScreen()
  })

  it('says that it checks, and keeps its line while it checks again', async () => {
    source.editEvent.mockResolvedValue(OFFLINE)
    const lookUps: ((answer: ApiResult<EventDetail>) => void)[] = []
    await open()
    source.getEvent.mockImplementation(() => new Promise((resolve) => lookUps.push(resolve)))
    await drag('Swim', 4)
    expect(screen.getByText('Checking')).toBeOnTheScreen()
    expect(saving()).toBeNull()
    await act(async () => lookUps[0]!(OFFLINE))
    await press('Check again')
    expect(unsure()).toBeOnTheScreen()
    expect(screen.queryByText('Checking')).toBeNull()
    expect(button('Check again')).toBeDisabled()
    expect(lookUps).toHaveLength(2)
  })

  it('is looked at again only when the server is done, counted from the sending', async () => {
    const answers = holdEdits()
    await open()
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)

    await pass(27_000)
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    expect(source.getEvent).toHaveBeenCalledTimes(1)
    await pass(3_000)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  /** A move whose event never loads by itself again, though the lists do. */
  async function leaveUnsure(): Promise<void> {
    const answers = holdEdits()
    await open()
    source.getEvent.mockResolvedValue(OFFLINE)
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    expect(unsure()).toBeOnTheScreen()
  }

  it('is saved when lists loaded after the server is done show the new time', async () => {
    await leaveUnsure()
    await pass(SECOND_LOOK)
    put(MOVED)
    await refresh()

    expect(unsure()).toBeNull()
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    await drag('Read', 1)
    expect(source.editEvent).toHaveBeenCalledTimes(2)
  })

  it('was not saved when lists loaded after the server is done show the old time', async () => {
    await leaveUnsure()
    await pass(SECOND_LOOK)
    await refresh()

    expect(unsure()).toBeNull()
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 1:00 to 2:00 PM now.')).toBeOnTheScreen()
    await press('Try again')
    expect(source.editEvent).toHaveBeenCalledTimes(2)
  })

  it('was changed somewhere else when those lists show another time', async () => {
    await leaveUnsure()
    await pass(SECOND_LOOK)
    put(detailOf({ ...SWIM, startAt: at('20:00'), endAt: at('21:00') }))
    await refresh()

    expect(screen.getByText(CHANGED)).toBeOnTheScreen()
    expect(screen.getByText('It is on Tuesday, January 5, 8:00 to 9:00 PM now.')).toBeOnTheScreen()
  })

  it('is not settled by lists loaded while the server may still write', async () => {
    await leaveUnsure()
    await pass(5_000)
    await refresh()

    expect(unsure()).toBeOnTheScreen()
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
  })

  it('stays settled when the look that was under way fails after that', async () => {
    await leaveUnsure()
    await pass(SECOND_LOOK)
    const lookUps: ((answer: ApiResult<EventDetail>) => void)[] = []
    source.getEvent.mockImplementation(() => new Promise((resolve) => lookUps.push(resolve)))
    put(MOVED)
    await refresh()
    expect(lookUps).toHaveLength(1)
    await act(async () => lookUps[0]!(OFFLINE))
    await pass()

    expect(unsure()).toBeNull()
    expect(modals()).toHaveLength(0)
  })

  it('that is settled leaves the next move alone when its look fails after that', async () => {
    await leaveUnsure()
    await pass(SECOND_LOOK)
    const lookUps: ((answer: ApiResult<EventDetail>) => void)[] = []
    source.getEvent.mockImplementation(() => new Promise((resolve) => lookUps.push(resolve)))
    put(MOVED)
    await refresh()
    await drag('Read', 4)
    expect(standsAt('Read', '7:00 to 8:00 PM')).toBe(true)
    await act(async () => lookUps[0]!(OFFLINE))

    expect(standsAt('Read', '7:00 to 8:00 PM')).toBe(true)
  })

  it('lets an event of a reminder wait while its question is open', async () => {
    events = [{ ...SWIM, seriesId: 'S' }, READ]
    await open()
    await drag('Swim', 4)
    await act(async () => setEventToOpen(READ))
    await pass()
    expect(details('Read')).toBeNull()
    expect(screen.getByText('Change this event or all in the series?')).toBeOnTheScreen()

    await press('Cancel')
    expect(details('Read')).toBeOnTheScreen()
    expect(useEventToOpen.getState().event).toBeNull()
  })

  it('is told only on the Calendar tab', async () => {
    const answers = holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    mockFocused = false
    await screen.rerender(app(store, 'live'))
    await answers[0]!(OFFLINE)
    await pass(SECOND_LOOK)
    expect(modals()).toHaveLength(0)

    mockFocused = true
    await screen.rerender(app(store, 'live'))
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })
})

describe('a move the app was closed on', () => {
  const KEY = 'cybond.move.live'

  it('that was written is found saved at the next start, and forgotten', async () => {
    const answers = holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    expect(await store.getItem(KEY)).toContain(at('17:00'))
    await screen.unmount()
    await answers[0]!('lost')

    await openLive(store)
    expect(modals()).toHaveLength(0)
    expect(standsAt('Swim', '5:00 to 6:00 PM')).toBe(true)
    expect(await store.getItem(KEY)).toBeNull()
  })

  it('that was not written is told, and kept until that is closed', async () => {
    holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    await screen.unmount()

    await openLive(store)
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    await pass(SECOND_LOOK)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
    expect(await store.getItem(KEY)).not.toBeNull()
    await press('Close')
    expect(await store.getItem(KEY)).toBeNull()
  })

  it.each([
    [
      'was changed somewhere else',
      [{ ...SWIM, startAt: at('20:00'), endAt: at('21:00') }],
      CHANGED,
    ],
    ['is gone', [READ], GONE],
  ])('says so when the event %s, by its name', async (_, eventsThen, text) => {
    holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    await screen.unmount()

    events = eventsThen
    await openLive(store)
    expect(screen.getByText(text)).toBeOnTheScreen()
    expect(screen.queryByText(/not saved|not deleted/)).toBeNull()
    await press('Close')
    expect(await store.getItem(KEY)).toBeNull()
  })

  it('stays kept when the calendar is gone between the two looks, and nothing looks then', async () => {
    const answers = holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    await answers[0]!(OFFLINE)
    await screen.unmount()
    const asked = source.getEvent.mock.calls.length
    await pass(SECOND_LOOK)
    expect(source.getEvent).toHaveBeenCalledTimes(asked)

    // The server is done by now, so one look is enough.
    await openLive(store)
    expect(source.getEvent).toHaveBeenCalledTimes(asked + 1)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  it('stays kept for the next start when the phone could not read it, and locks nothing', async () => {
    holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    await screen.unmount()
    const entry = await store.getItem(KEY)

    const failsNow = (key: string): Promise<string | null> =>
      key === KEY ? Promise.reject(new Error('disk')) : store.getItem(key)
    await openLive({ ...store, getItem: failsNow })
    expect(await store.getItem(KEY)).toBe(entry)
    await press(/^Read/)
    expect(button('Edit')).toBeOnTheScreen()
    await screen.unmount()

    await openLive(store)
    await pass(SECOND_LOOK)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  it.each(['{', '{"event":{},"time":{}}'])('is dropped when it can’t be read: %s', async (text) => {
    const store = createMemoryStore()
    await store.setItem(KEY, text)
    await openLive(store)
    expect(await store.getItem(KEY)).toBeNull()
    await drag('Swim', 4)
    expect(source.editEvent).toHaveBeenCalledTimes(1)
  })

  it('was kept before it was sent, and stays kept while nobody knows', async () => {
    const store = createMemoryStore()
    let keptThen: string | null = null
    source.editEvent.mockImplementation(async () => {
      keptThen = await store.getItem(KEY)
      return OFFLINE
    })
    await openLive(store)
    source.getEvent.mockResolvedValue(OFFLINE)
    await drag('Swim', 4)
    await pass()
    expect(keptThen).toContain(at('17:00'))
    expect(unsure()).toBeOnTheScreen()
    expect(await store.getItem(KEY)).toBe(keptThen)
  })

  it('counts the time from when it went out, not from when the phone began to keep it', async () => {
    const answers = holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    const keep = store.setItem
    jest.spyOn(store, 'setItem').mockImplementation(async (key, value) => {
      if (key === KEY) await new Promise((resolve) => setTimeout(resolve, 4_000))
      return keep(key, value)
    })
    await drag('Swim', 4)
    await pass(4_000)
    await answers[0]!(OFFLINE)
    await pass(27_500)
    expect(screen.queryByText(NOT_SAVED)).toBeNull()
    await pass(3_000)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
  })

  it('is looked at once when the server was done long before the next start', async () => {
    holdEdits()
    const store = createMemoryStore()
    await openLive(store)
    await drag('Swim', 4)
    await screen.unmount()
    await pass(60_000)

    const asked = source.getEvent.mock.calls.length
    await openLive(store)
    expect(screen.getByText(NOT_SAVED)).toBeOnTheScreen()
    expect(source.getEvent).toHaveBeenCalledTimes(asked + 1)
  })

  it('says nothing of a move in the details while what is kept is read', async () => {
    const store = createMemoryStore()
    const slow: KeyValueStore = {
      ...store,
      getItem: (key) => (key === KEY ? new Promise(() => undefined) : store.getItem(key)),
    }
    await openLive(slow)
    await press(/^Read/)

    expect(details('Read')).toBeOnTheScreen()
    expect(screen.queryByText(BUSY)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('locks the events until what is kept was read', async () => {
    const store = createMemoryStore()
    let read: (text: string | null) => void = () => undefined
    const slow: KeyValueStore = {
      ...store,
      getItem: (key) =>
        key === KEY ? new Promise((resolve) => (read = resolve)) : store.getItem(key),
    }
    await openLive(slow)
    await drag('Swim', 4)
    expect(source.editEvent).not.toHaveBeenCalled()
    await act(async () => read(null))
    await drag('Swim', 4)
    expect(source.editEvent).toHaveBeenCalledTimes(1)
  })

  it('stays kept when its answer comes after the calendar is gone, for the next one', async () => {
    const lookUps: ((answer: ApiResult<EventDetail>) => void)[] = []
    const store = createMemoryStore()
    source.editEvent.mockResolvedValue(OFFLINE)
    await openLive(store)
    source.getEvent.mockImplementation(() => new Promise((resolve) => lookUps.push(resolve)))
    await drag('Swim', 4)
    await screen.unmount()
    const there = { ...SWIM, startAt: at('17:00'), endAt: at('18:00') }
    await act(async () => lookUps[0]!({ ok: true, data: detailOf(there) }))
    expect(await store.getItem(KEY)).not.toBeNull()
  })

  it('is sent also when it can’t be kept', async () => {
    const no = (): Promise<never> => Promise.reject(new Error('disk'))
    await openLive({ getItem: no, setItem: no, removeItem: no })
    await drag('Swim', 4)
    expect(source.editEvent).toHaveBeenCalledTimes(1)
  })

  it('is not kept in the demo, which starts afresh', async () => {
    holdEdits()
    const store = createMemoryStore()
    const setItem = jest.spyOn(store, 'setItem')
    await render(app(store, 'demo'))
    await pass()
    await drag('Swim', 4)
    expect(source.editEvent).toHaveBeenCalledTimes(1)
    expect(setItem.mock.calls.filter(([key]) => key.startsWith('cybond.move'))).toEqual([])
  })
})
