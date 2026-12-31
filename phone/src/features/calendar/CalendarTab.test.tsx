import 'react-native-gesture-handler/jestSetup'
import { focusManager } from '@tanstack/react-query'
import { act, fireEvent, render, screen, userEvent, within } from '@testing-library/react-native'
import { router } from 'expo-router'
import { AccessibilityInfo } from 'react-native'

import { friendsNotAsked } from '@/data/testing'
import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import type { ApiResult, CybondSource } from '@/data/source'
import { noCy } from '@/data/testing-cy'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'

import { CalendarTab } from './CalendarTab'
import { at, makeEvent } from './testing'
import type { CalendarProps } from './types'

jest.mock('expo-router', () => ({ router: { navigate: jest.fn() }, useIsFocused: () => true }))
/** Every `onDateChange` the screen was drawn with. */
const mockDateChanges = new Set<unknown>()
jest.mock('./CalendarScreen', () => {
  const actual = jest.requireActual<typeof import('./CalendarScreen')>('./CalendarScreen')
  return {
    CalendarScreen: (props: CalendarProps) => {
      mockDateChanges.add(props.onDateChange)
      return actual.CalendarScreen(props)
    },
  }
})
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))
jest
  .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(
    () => ({ timeZone: 'UTC', hourCycle: 'h12' }) as Intl.ResolvedDateTimeFormatOptions,
  )

const KEY = 'cybond.calendar.view'
const SWIM = makeEvent('Swim', at('17:00'), at('18:00'), { hasPlan: true })
const READ = makeEvent('Read', at('19:00'), at('20:00'), { tracked: true })

const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })

const detailOf = (event: ScheduleEvent): EventDetail => ({
  ...event,
  description: `About ${event.id}`,
  plan: null,
})

/** Five days, from two days before this week into it. */
const TRIP = makeEvent('Trip', at('00:00', '2027-01-01'), at('23:59'), { allDay: true })
let events: readonly ScheduleEvent[]

const source: CybondSource = {
  getProfile: async () => ({ ok: false, error: { kind: 'refused' } }),
  getHabits: async () => ({ ok: false, error: { kind: 'refused' } }),
  getSchedule: async ({ from, to }) =>
    good({
      timeZone: 'UTC',
      from,
      to,
      events: events.filter((event) => event.localDate >= from && event.localDate <= to),
      truncated: false,
    }),
  getEvent: async (id) => good(detailOf(id === SWIM.id ? SWIM : READ)),
  saveCheckIn: jest.fn(),
  createEvent: jest.fn(),
  editEvent: jest.fn(),
  deleteEvent: jest.fn(),
  ...friendsNotAsked,
  getSeriesDeletePreview: jest.fn(),
  cy: noCy,
}

let store: KeyValueStore

async function pass(ms = 100): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

async function open(): Promise<void> {
  await render(
    <DataProvider mode="demo" makeSource={() => source} store={store}>
      <CalendarTab />
    </DataProvider>,
  )
  await pass()
}

const press = async (name: string | RegExp): Promise<void> => {
  await userEvent.press(screen.getByRole('button', { name }))
  await pass()
}

const view = (name: string): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('radio', { name })

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('12:00')) })
  jest.mocked(router.navigate).mockClear()
  useSession.setState({ mode: 'demo' })
  store = createMemoryStore()
  events = [SWIM, READ]
  mockDateChanges.clear()
})

afterEach(() => {
  jest.useRealTimers()
})

describe('the Calendar tab', () => {
  it('opens on today in the Day view, marked as the demo', async () => {
    await open()

    expect(view('Day')).toBeChecked()
    expect(screen.getByRole('button', { name: /^Tuesday, January 5, today/ })).toBeSelected()
    expect(screen.getByRole('button', { name: /^Swim/ })).toBeOnTheScreen()
    expect(screen.getByText('Demo')).toBeOnTheScreen()
  })

  it('has no demo mark for a signed-in person', async () => {
    useSession.setState({ mode: 'signed-out' })

    await open()

    expect(screen.queryByText('Demo')).toBeNull()
  })

  it('remembers the chosen view', async () => {
    await open()

    await userEvent.press(view('Week'))
    await pass()

    expect(view('Week')).toBeChecked()
    expect(await store.getItem(KEY)).toBe('week')
  })

  it('opens in the view kept on the phone', async () => {
    await store.setItem(KEY, 'agenda')

    await open()

    expect(view('Agenda')).toBeChecked()
  })

  it.each(['month', '', '{"view":"week"}'])('opens in Day when %j was kept', async (kept) => {
    await store.setItem(KEY, kept)

    await open()

    expect(view('Day')).toBeChecked()
  })

  it('opens in Day when the phone cannot read or keep the choice', async () => {
    store = {
      getItem: () => Promise.reject(new Error('no storage')),
      setItem: () => Promise.reject(new Error('no storage')),
      removeItem: () => Promise.resolve(),
    }
    await open()
    expect(view('Day')).toBeChecked()

    await userEvent.press(view('Week'))
    await pass()

    expect(view('Week')).toBeChecked()
  })

  it('goes to another date and comes back to today', async () => {
    await open()

    await press('Next day')
    expect(screen.getByRole('button', { name: /^Wednesday, January 6/ })).toBeSelected()
    expect(screen.queryByRole('button', { name: /^Swim/ })).toBeNull()
    await press('Today')

    expect(screen.getByRole('button', { name: /^Tuesday, January 5/ })).toBeSelected()
  })

  it('moves with the day while it shows today', async () => {
    jest.setSystemTime(Date.parse(at('23:59')))
    await open()

    await pass(2 * 60_000)

    expect(screen.getByRole('button', { name: /^Wednesday, January 6, today/ })).toBeSelected()
  })

  it('follows the day again once today is chosen', async () => {
    jest.setSystemTime(Date.parse(at('23:59')))
    await open()
    await press('Next day')
    await press('Previous day')

    await pass(2 * 60_000)

    expect(screen.getByRole('button', { name: /^Wednesday, January 6, today/ })).toBeSelected()
  })

  it('keeps one handler for a new date while the clock moves, so a swipe is not dropped', async () => {
    await open()

    await pass(5 * 60_000)

    expect(mockDateChanges.size).toBe(1)
  })

  it.each(['Day', 'Week', 'Agenda'])(
    'shows in %s an event that began days before the week',
    async (name) => {
      events = [TRIP]
      await open()

      await userEvent.press(view(name))
      await pass()

      expect(screen.getAllByRole('button', { name: /^Trip/ })[0]).toBeOnTheScreen()
    },
  )

  it('stays on a chosen date when the day changes', async () => {
    jest.setSystemTime(Date.parse(at('23:59')))
    await open()
    await press('Previous day')

    await pass(2 * 60_000)

    expect(screen.getByRole('button', { name: /^Monday, January 4/ })).toBeSelected()
  })
})

describe('the month picker', () => {
  const picker = () => screen.queryByTestId('month-picker')
  async function pick(): Promise<void> {
    await open()
    await press(/choose a date$/)
  }

  it('opens from the month name, picks a day and says what came up', async () => {
    const say = jest.spyOn(AccessibilityInfo, 'announceForAccessibility')
    await pick()
    expect(screen.getByRole('header', { name: 'January 2027' })).toBeOnTheScreen()
    expect(
      within(picker()!).getByRole('button', { name: 'Tuesday, January 5, today' }),
    ).toBeSelected()

    await press('Next month')
    const day = screen.getByRole('button', { name: 'Sunday, February 14' })
    expect(day).toHaveStyle({ minHeight: 44 })
    await press('Sunday, February 14')

    expect(picker()).toBeNull()
    expect(screen.getByRole('button', { name: /^Sunday, February 14/ })).toBeSelected()
    expect(say).toHaveBeenCalledWith('Sunday, February 14')
  })

  it('goes back over the turn of the year', async () => {
    await pick()
    await press('Previous month')
    expect(screen.getByRole('header', { name: 'December 2026' })).toBeOnTheScreen()
  })

  it.each([
    ['its button', () => press('Close')],
    [
      'the back gesture of the phone',
      () =>
        fireEvent(screen.container.queryAll(({ type }) => type === 'Modal')[0]!, 'requestClose'),
    ],
    ['the escape of a screen reader', () => fireEvent(picker()!, 'accessibilityEscape')],
    [
      'a press beside it',
      () => userEvent.press(screen.getByTestId('month-backdrop', { includeHiddenElements: true })),
    ],
  ])('closes by %s without picking', async (_name, leave) => {
    await pick()
    await leave()
    expect(picker()).toBeNull()
    expect(screen.getByRole('button', { name: /^Tuesday, January 5, today/ })).toBeSelected()
  })
})

describe('an event', () => {
  it('opens with what the list knows, then its description', async () => {
    await open()

    await userEvent.press(screen.getByRole('button', { name: /^Swim/ }))
    expect(screen.getByRole('header', { name: 'Swim' })).toBeOnTheScreen()
    await pass()

    expect(screen.getByText(`About ${SWIM.id}`)).toBeOnTheScreen()
  })

  it('closes', async () => {
    await open()
    await press(/^Swim/)

    await press('Close')

    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
  })

  it('closes by the back gesture of the phone', async () => {
    await open()
    await press(/^Swim/)

    await fireEvent(screen.container.queryAll(({ type }) => type === 'Modal')[0]!, 'requestClose')

    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
  })

  /** A minute or more later, the app comes back to the front and loads again. */
  async function comeBack(): Promise<void> {
    await pass(2 * 60_000)
    await act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await pass()
  }

  it('shows a change that a later load brings', async () => {
    await open()
    await press(/^Swim/)
    events = [{ ...SWIM, title: 'Laps' }, READ]

    await comeBack()

    expect(screen.getByRole('header', { name: 'Laps' })).toBeOnTheScreen()
  })

  it('closes when a later load no longer has it, and stays closed', async () => {
    await open()
    await press(/^Swim/)
    events = [READ]

    await comeBack()
    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
    events = [SWIM, READ]
    await comeBack()

    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
  })

  it('closes when it is gone, though another week did not load', async () => {
    const asked = jest.spyOn(source, 'getSchedule')
    const answer = asked.getMockImplementation()!
    asked.mockImplementation(async (query) =>
      query.from > '2027-01-05' ? { ok: false, error: { kind: 'refused' } } : answer(query),
    )
    await open()
    await press(/^Swim/)
    events = [READ]

    await comeBack()

    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
    asked.mockRestore()
  })

  it('closes when the server says it is gone, before the week is due again', async () => {
    const asked = jest.spyOn(source, 'getEvent')
    asked.mockResolvedValue({ ok: false, error: { kind: 'refused', status: 404 } })
    await open()
    events = [READ]

    await press(/^Swim/)

    expect(screen.queryByRole('header', { name: 'Swim' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Swim/ })).toBeNull()
    asked.mockRestore()
  })

  it('stays open, as last known, when the days on show move to another week', async () => {
    await open()
    await press(/^Swim/)
    events = [{ ...SWIM, title: 'Laps' }, READ]
    await comeBack()

    jest.setSystemTime(Date.parse(at('12:00', '2027-01-19')))
    await pass(2 * 60_000)

    expect(screen.getByRole('header', { name: 'Laps' })).toBeOnTheScreen()
  })

  it('stays open as it was seen last when a later load leaves it out', async () => {
    const asked = jest.spyOn(source, 'getSchedule')
    const answer = asked.getMockImplementation()!
    await open()
    await press(/^Swim/)
    events = [{ ...SWIM, title: 'Laps' }, READ]
    await comeBack()
    // Cut short, so nobody knows whether it is gone.
    events = [READ]
    asked.mockImplementation(async (query) => {
      const loaded = await answer(query)
      return loaded.ok ? good({ ...loaded.data, truncated: true }) : loaded
    })
    await comeBack()

    expect(screen.queryByRole('button', { name: /^Laps/ })).toBeNull()
    expect(screen.getByRole('header', { name: 'Laps' })).toBeOnTheScreen()
    asked.mockRestore()
  })

  it.each([
    ['Swim', 'Open session', SWIM],
    ['Read', 'Check in', READ],
  ])('takes %s to its session from "%s"', async (title, label, event) => {
    await open()
    await press(new RegExp(`^${title}`))

    await press(label)

    expect(router.navigate).toHaveBeenCalledWith(
      {
        pathname: '/session/[eventId]',
        params: { eventId: event.id },
      },
      { dangerouslySingular: true },
    )
    expect(screen.queryByRole('header', { name: title })).toBeNull()
  })
})
