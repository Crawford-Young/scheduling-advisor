import { act, render, screen, userEvent } from '@testing-library/react-native'
import { router } from 'expo-router'

import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import type { ApiResult, CybondSource } from '@/data/source'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'

import { CalendarTab } from './CalendarTab'
import { at, makeEvent } from './testing'

jest.mock('expo-router', () => ({ router: { navigate: jest.fn() } }))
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

const source: CybondSource = {
  getProfile: async () => ({ ok: false, error: { kind: 'refused' } }),
  getHabits: async () => ({ ok: false, error: { kind: 'refused' } }),
  getSchedule: async ({ from, to }) =>
    good({
      timeZone: 'UTC',
      from,
      to,
      events: [SWIM, READ].filter((event) => event.localDate >= from && event.localDate <= to),
      truncated: false,
    }),
  getEvent: async (id) => good(detailOf(id === SWIM.id ? SWIM : READ)),
  saveCheckIn: jest.fn(),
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

  it('stays on a chosen date when the day changes', async () => {
    jest.setSystemTime(Date.parse(at('23:59')))
    await open()
    await press('Previous day')

    await pass(2 * 60_000)

    expect(screen.getByRole('button', { name: /^Monday, January 4/ })).toBeSelected()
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

  it.each([
    ['Swim', 'Open session', SWIM],
    ['Read', 'Check in', READ],
  ])('takes %s to its session from "%s"', async (title, label, event) => {
    await open()
    await press(new RegExp(`^${title}`))

    await press(label)

    expect(router.navigate).toHaveBeenCalledWith({
      pathname: '/session/[eventId]',
      params: { eventId: event.id },
    })
    expect(screen.queryByRole('header', { name: title })).toBeNull()
  })
})
