import { focusManager, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { friendsNotAsked } from '@/data/testing'
import { act, render, screen, userEvent } from '@testing-library/react-native'
import { router, usePathname } from 'expo-router'
import { useEffect } from 'react'
import { Alert, Modal } from 'react-native'

import { ScreenModal } from '@/components/ScreenModal'
import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import { noCy } from '@/data/testing-cy'
import { at, makeEvent } from '@/features/calendar/testing'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { loadedEvent } from '@/data/check-in-changes'
import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache, type CacheMode } from '@/storage/week-cache'

import { useEventToOpen } from './event-to-open'
import { OpenedReminder } from './OpenedReminder'
import { getPhoneNotifications, type OpenedNotification } from './phone-notifications'

jest.mock('expo-router', () => ({
  router: { navigate: jest.fn(), dismissTo: jest.fn() },
  usePathname: jest.fn(),
}))
jest.mock('./phone-notifications', () => ({ getPhoneNotifications: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const SWIM = makeEvent('Swim', at('17:00'), at('18:00'), { hasPlan: true })
const READ = makeEvent('Read', at('19:00'), at('20:00'), { tracked: true })
const DENTIST = makeEvent('Dentist', at('10:00', '2027-01-07'), at('11:00', '2027-01-07'))
const OFFLINE: ApiFailure = { kind: 'offline' }
const NOT_FOUND: ApiFailure = { kind: 'refused', status: 404, code: 'not_found' }

const GONE_TEXT = 'This event is no longer in your calendar.'
const OFFLINE_TEXT = "You're offline, and this event isn't loaded yet."

const good = <T,>(data: T): ApiResult<T> => ({ ok: true, data })
const bad = (error: ApiFailure): { readonly ok: false; readonly error: ApiFailure } => ({
  ok: false,
  error,
})
const detailOf = (event: ScheduleEvent): EventDetail => ({
  ...event,
  description: null,
  plan: null,
})

const getEvent = jest.fn<Promise<ApiResult<EventDetail>>, [string]>()
const refuse = async (): Promise<ReturnType<typeof bad>> => bad(OFFLINE)
const source: CybondSource = {
  getProfile: refuse,
  getHabits: refuse,
  getSchedule: refuse,
  getEvent,
  saveCheckIn: jest.fn(),
  createEvent: jest.fn(),
  editEvent: jest.fn(),
  deleteEvent: jest.fn(),
  ...friendsNotAsked,
  getSeriesDeletePreview: jest.fn(),
  cy: noCy,
}

let store: KeyValueStore
const listeners = new Set<(opened: OpenedNotification) => void>()

async function pass(ms = 100): Promise<void> {
  await act(() => jest.advanceTimersByTimeAsync(ms))
}

async function tap(eventId: string, mode: CacheMode = 'live'): Promise<void> {
  await act(async () => listeners.forEach((listener) => listener({ mode, eventId })))
  await pass()
}

/** The week as the phone keeps it: what is known without a network. */
async function keep(events: readonly ScheduleEvent[]): Promise<void> {
  const week = { timeZone: 'UTC', from: '2027-01-02', to: '2027-01-09', events, truncated: false }
  await createWeekCache(store, 'live').save('week', week, Date.now())
}

let client: QueryClient
function HoldClient(): null {
  const held = useQueryClient()
  useEffect(() => {
    client = held
  }, [held])
  return null
}

const app = (modal = false) => (
  <DataProvider mode="live" makeSource={() => source} store={store}>
    <OpenedReminder />
    <HoldClient />
    {modal ? <ScreenModal /> : null}
  </DataProvider>
)

async function open(): Promise<void> {
  await render(app())
  await pass()
}

const toSession = (eventId: string): object[] => [
  { pathname: '/session/[eventId]', params: { eventId } },
  { dangerouslySingular: true },
]

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('12:00')) })
  jest.clearAllMocks()
  jest
    .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    .mockReturnValue({ timeZone: 'UTC', hourCycle: 'h12' } as Intl.ResolvedDateTimeFormatOptions)
  jest.mocked(usePathname).mockReturnValue('/')
  jest.mocked(getPhoneNotifications).mockReturnValue({
    onOpened: (listener: (opened: OpenedNotification) => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  } as ReturnType<typeof getPhoneNotifications>)
  getEvent.mockResolvedValue(bad(OFFLINE))
  store = createMemoryStore()
  useEventToOpen.setState({ event: null })
  useSession.setState({ mode: 'signed-in', signingOut: false })
})

afterEach(() => {
  focusManager.setFocused(undefined)
  listeners.clear()
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('an event the phone knows', () => {
  it.each([
    ['with a plan', SWIM],
    ['that is checked in by yes or no', READ],
  ])('opens the session of one %s, without a network', async (_what, event) => {
    await keep([event])
    await open()
    await tap(event.id)

    expect(jest.mocked(router.navigate).mock.calls).toEqual([toSession(event.id)])
    expect(useEventToOpen.getState().event).toBeNull()
    expect(screen.toJSON()).toBeNull()
  })

  it('opens another one in the calendar, without a network', async () => {
    await keep([DENTIST])
    await open()
    await tap(DENTIST.id)

    expect(jest.mocked(router.navigate).mock.calls).toEqual([['/calendar']])
    expect(useEventToOpen.getState().event).toMatchObject({
      id: 'Dentist',
      localDate: '2027-01-07',
    })
    await pass(5000)
    expect(router.navigate).toHaveBeenCalledTimes(1)
    expect(screen.toJSON()).toBeNull()
  })

  it('says that it is gone once the server says so', async () => {
    await keep([DENTIST])
    getEvent.mockResolvedValue(bad(NOT_FOUND))
    await open()
    await tap(DENTIST.id)

    expect(router.navigate).toHaveBeenCalledWith('/calendar')
    expect(screen.getByText(GONE_TEXT)).toBeOnTheScreen()
    await userEvent.press(screen.getByRole('button', { name: 'Go back' }))
    expect(screen.toJSON()).toBeNull()
  })

  it('says nothing when it is deleted later, by the person', async () => {
    await keep([DENTIST])
    getEvent.mockResolvedValue(good(detailOf(DENTIST)))
    await open()
    await tap(DENTIST.id)
    getEvent.mockResolvedValue(bad(NOT_FOUND))
    await pass(120_000)
    // Whatever still watched the event would load it now.
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await pass()
    expect(getEvent).toHaveBeenCalledTimes(1)
    expect(screen.toJSON()).toBeNull()
  })

  it('asks the server again for one it loaded some minutes ago, and says that it is gone', async () => {
    getEvent.mockResolvedValue(good(detailOf(DENTIST)))
    await open()
    await tap(DENTIST.id)
    getEvent.mockResolvedValue(bad(NOT_FOUND))
    await pass(120_000)
    await tap(DENTIST.id)
    expect(screen.getByText(GONE_TEXT)).toBeOnTheScreen()
  })

  it('opens the same one again at a second tap', async () => {
    await keep([SWIM])
    await open()
    await tap(SWIM.id)
    await tap(SWIM.id)
    expect(router.navigate).toHaveBeenCalledTimes(2)
  })
})

describe('an event the phone does not know', () => {
  it('shows that it loads, then opens it', async () => {
    let answer: (result: ApiResult<EventDetail>) => void = () => undefined
    getEvent.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await open()
    await tap(SWIM.id)
    expect(screen.getByRole('header', { name: 'Event' })).toBeOnTheScreen()
    expect(router.navigate).not.toHaveBeenCalled()

    await act(async () => answer(good(detailOf(SWIM))))
    await pass()
    expect(jest.mocked(router.navigate).mock.calls).toEqual([toSession('Swim')])
    expect(screen.toJSON()).toBeNull()
  })

  it('opens one without a session on its day in the zone of the phone', async () => {
    getEvent.mockResolvedValue(good(detailOf(DENTIST)))
    await open()
    await tap(DENTIST.id)
    expect(jest.mocked(router.navigate).mock.calls).toEqual([['/calendar']])
    expect(useEventToOpen.getState().event).toMatchObject({
      id: 'Dentist',
      localDate: '2027-01-07',
    })
  })

  it('puts it into the week that was loaded without it, which would take it for deleted', async () => {
    await keep([SWIM])
    getEvent.mockResolvedValue(good(detailOf(DENTIST)))
    await open()
    await tap(DENTIST.id)
    client.removeQueries({ queryKey: ['event'] })
    expect(loadedEvent(client, 'live', DENTIST.id)).toMatchObject({ localDate: '2027-01-07' })
  })

  it('says that there is no network, and opens it when it is tried again', async () => {
    await open()
    await tap(DENTIST.id)
    await pass(5000)
    expect(screen.getByText(OFFLINE_TEXT)).toBeOnTheScreen()

    getEvent.mockResolvedValue(good(detailOf(DENTIST)))
    await userEvent.press(screen.getByRole('button', { name: 'Try again' }))
    await pass()
    expect(router.navigate).toHaveBeenCalledWith('/calendar')
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull()
  })

  it.each([
    ['is gone', bad(NOT_FOUND)],
    ['has no time any more', good<EventDetail>({ ...detailOf(SWIM), startAt: null, endAt: null })],
  ])('says so when it %s', async (_what, answer) => {
    getEvent.mockResolvedValue(answer)
    await open()
    await tap(SWIM.id)
    expect(screen.getByText(GONE_TEXT)).toBeOnTheScreen()
    expect(router.navigate).not.toHaveBeenCalled()

    await userEvent.press(screen.getByRole('button', { name: 'Back' }))
    expect(screen.toJSON()).toBeNull()
  })
})

describe('when the app is not there yet', () => {
  it('keeps the tap that opened it until what the phone keeps was read', async () => {
    await keep([SWIM])
    const read = store.getItem
    store.getItem = async (key) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return read(key)
    }
    await render(app())
    await tap(SWIM.id)
    expect(router.navigate).not.toHaveBeenCalled()
    expect(screen.toJSON()).toBeNull()

    await pass(10_000)
    expect(jest.mocked(router.navigate).mock.calls).toEqual([toSession('Swim')])
  })

  it('opens the newest of two', async () => {
    await keep([SWIM, DENTIST])
    await render(app())
    await act(async () => {
      for (const { id } of [DENTIST, SWIM]) {
        listeners.forEach((listener) => listener({ mode: 'live', eventId: id }))
      }
    })
    await pass()
    expect(jest.mocked(router.navigate).mock.calls).toEqual([toSession('Swim')])
  })
})

describe('a tap that is not for these data', () => {
  it('does nothing when it is of the demo', async () => {
    await keep([SWIM])
    await open()
    await tap(SWIM.id, 'demo')
    expect(router.navigate).not.toHaveBeenCalled()
    expect(getEvent).not.toHaveBeenCalled()
  })

  it('is not listened for once the data are gone, and nothing is left for the next person', async () => {
    await keep([DENTIST])
    await open()
    await tap(DENTIST.id)
    expect(useEventToOpen.getState().event).not.toBeNull()

    await screen.unmount()
    expect(listeners.size).toBe(0)
    expect(useEventToOpen.getState().event).toBeNull()
  })

  it('has nothing to listen to on the web', async () => {
    jest.mocked(getPhoneNotifications).mockReturnValue(null)
    await open()
    expect(screen.toJSON()).toBeNull()
  })
})

describe('an event that waits for the calendar', () => {
  it.each([
    ['a session', SWIM.id],
    ['one that is still loading', 'unknown'],
  ])('is dropped by a later tap on %s', async (_, eventId) => {
    await keep([SWIM, DENTIST])
    await open()
    await tap(DENTIST.id)
    expect(useEventToOpen.getState().event?.id).toBe(DENTIST.id)
    getEvent.mockImplementation(() => new Promise(() => undefined))

    await tap(eventId)

    expect(useEventToOpen.getState().event).toBeNull()
  })
})

describe('over a session that is open', () => {
  let alert: jest.SpyInstance<void, Parameters<typeof Alert.alert>>
  const answer = async (text: string): Promise<void> => {
    const buttons = alert.mock.calls.at(-1)?.[2] ?? []
    await act(async () => void buttons.find((button) => button.text === text)?.onPress?.())
    await pass()
  }

  beforeEach(async () => {
    alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    jest.mocked(usePathname).mockReturnValue('/session/Read')
    await keep([SWIM, DENTIST])
    await open()
  })

  it('opens another session at once', async () => {
    await tap(SWIM.id)
    expect(alert).not.toHaveBeenCalled()
    expect(router.navigate).toHaveBeenCalledWith(...toSession('Swim'))
  })

  it('asks before it leaves for the calendar, once', async () => {
    await tap(DENTIST.id)
    await pass(5000)
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert.mock.calls[0]!.slice(0, 2)).toEqual([
      'Leave this session?',
      'The reminder opens in the calendar. A check-in you have not saved will be lost.',
    ])
    expect(router.dismissTo).not.toHaveBeenCalled()

    await answer('Leave')
    expect(jest.mocked(router.dismissTo).mock.calls).toEqual([['/calendar']])
    expect(router.navigate).not.toHaveBeenCalled()
    expect(useEventToOpen.getState().event).toMatchObject({ id: 'Dentist' })
  })

  it('stays when told to', async () => {
    await tap(DENTIST.id)
    await answer('Stay')
    expect(router.dismissTo).not.toHaveBeenCalled()
    expect(useEventToOpen.getState().event).toBeNull()

    await tap(DENTIST.id)
    expect(alert).toHaveBeenCalledTimes(2)
  })

  it('goes nowhere when the person was signed out under the question', async () => {
    await tap(DENTIST.id)
    await screen.unmount()
    await answer('Leave')
    expect(router.dismissTo).not.toHaveBeenCalled()
    expect(useEventToOpen.getState().event).toBeNull()
  })
})

describe('what it says', () => {
  beforeEach(() => getEvent.mockResolvedValue(bad(NOT_FOUND)))

  it('waits while a sheet is open, which would hide it', async () => {
    await render(app(true))
    await pass()
    await tap(SWIM.id)
    expect(screen.queryByText(GONE_TEXT)).toBeNull()
    expect(screen.container.queryAll((node) => node.type === Modal.name)).toHaveLength(1)

    await screen.rerender(app())
    await pass()
    expect(screen.getByText(GONE_TEXT)).toBeOnTheScreen()
  })

  it('leaves the screen to a sign-out', async () => {
    await open()
    await act(async () => useSession.setState({ signingOut: true }))
    await tap(SWIM.id)
    expect(screen.queryByText(GONE_TEXT)).toBeNull()
  })
})
