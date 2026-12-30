import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { AccessibilityInfo } from 'react-native'

import { DataProvider } from '@/data/DataProvider'
import type { ApiFailure, ApiResult, CybondSource, ScheduleQuery } from '@/data/source'
import { createDemoSource } from '@/demo/demo-source'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Schedule, ScheduleEvent } from '@/pure/types'
import { createMemoryStore } from '@/storage/key-value'

import { CalendarTab } from './CalendarTab'
import { SIZES } from './sizes'
import { at, makeEvent, TODAY } from './testing'

let mockIds = 0
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${String((mockIds += 1))}` }))
jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))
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
const OFFLINE: ApiResult<never> = { ok: false, error: { kind: 'offline' } }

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
    getSeriesDeletePreview: jest.fn(),
  }
}

/** Longer than a double tap. */
const pass = (ms = 1_000): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function open(view = 'day'): Promise<void> {
  const store = createMemoryStore()
  await store.setItem('cybond.calendar.view', view)
  await render(
    <DataProvider mode="demo" makeSource={() => source} store={store}>
      <CalendarTab />
    </DataProvider>,
  )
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
const modals = () => screen.container.queryAll(({ type }) => type === 'Modal')
const standsAt = (title: string, time: string): boolean =>
  screen.queryByRole('button', { name: new RegExp(`^${title}, .*${time}`) }) !== null

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('12:05')) })
  mockIds = 0
  events = [SWIM]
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
