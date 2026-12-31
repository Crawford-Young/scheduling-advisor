import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'

import { getPhoneNotifications } from './phone-notifications'
import { getPhoneNotifications as inBrowser } from './phone-notifications.web'

jest.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 6 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  getAllScheduledNotificationsAsync: jest.fn(),
  scheduleNotificationAsync: jest.fn(),
  cancelScheduledNotificationAsync: jest.fn(),
  getPresentedNotificationsAsync: jest.fn(),
  dismissNotificationAsync: jest.fn(),
  getLastNotificationResponse: jest.fn(),
  clearLastNotificationResponse: jest.fn(),
  addNotificationResponseReceivedListener: jest.fn(),
}))

const native = jest.mocked(Notifications)
/** As the app starts, before the phone can show one. */
const handler = native.setNotificationHandler.mock.calls[0]![0]!
const phone = getPhoneNotifications()!

const START = '2027-01-05T17:30:00.000Z'
const FIRE = Date.parse('2027-01-05T17:20:00.000Z')
const REMINDER = {
  eventId: 'a.b',
  startAt: START,
  fireAtMs: FIRE,
  title: 'Stretch',
  body: 'Starts at 5:30 PM',
}

type Request = Notifications.NotificationRequest
const request = (identifier: string, data: unknown = { startAt: START, fireAt: FIRE }): Request =>
  ({
    identifier,
    content: { title: 'Stretch', body: 'Starts at 5:30 PM', data },
    trigger: null,
  }) as unknown as Request
const shown = (identifier: string) => ({ date: 0, request: request(identifier) })
const tap = (identifier: string) =>
  ({
    actionIdentifier: 'made-up',
    notification: shown(identifier),
  }) as Notifications.NotificationResponse

/** What the phone answers about its permission. */
const permission = (over: object) =>
  ({ granted: false, canAskAgain: false, ...over }) as Notifications.NotificationPermissionsStatus

/** The phone's own memory of the last tap. */
let lastTap: Notifications.NotificationResponse | null

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse('2027-01-05T08:00:00.000Z') })
  jest.clearAllMocks()
  jest.replaceProperty(Platform, 'OS', 'ios')
  lastTap = null
  native.getLastNotificationResponse.mockImplementation(() => lastTap)
  native.clearLastNotificationResponse.mockImplementation(() => {
    lastTap = null
  })
  native.getAllScheduledNotificationsAsync.mockResolvedValue([])
  native.getPresentedNotificationsAsync.mockResolvedValue([])
  native.cancelScheduledNotificationAsync.mockResolvedValue()
  native.dismissNotificationAsync.mockResolvedValue()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it('is one for the whole app, and none in a browser', () => {
  expect(getPhoneNotifications()).toBe(phone)
  expect(inBrowser()).toBeNull()
})

it('shows a banner with sound while the app is open', async () => {
  expect(await handler.handleNotification(shown('any'))).toEqual({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  })
})

describe('the permission', () => {
  it.each([
    ['yes', { granted: true }],
    ['yes', { ios: { status: 3 }, canAskAgain: true }],
    ['ask', { canAskAgain: true, ios: { status: 0 } }],
    ['no', {}],
  ])('is "%s" for %j', async (answer, over) => {
    native.getPermissionsAsync.mockResolvedValue(permission(over))
    expect(await phone.allowed()).toBe(answer)
    expect(native.requestPermissionsAsync).not.toHaveBeenCalled()
  })

  it('is asked for without the badge', async () => {
    native.requestPermissionsAsync.mockResolvedValue(permission({ granted: true }))
    expect(await phone.ask()).toBe('yes')
    expect(native.requestPermissionsAsync).toHaveBeenCalledWith({
      ios: { allowAlert: true, allowSound: true, allowBadge: false },
    })
    expect(native.setNotificationChannelAsync).not.toHaveBeenCalled()
  })

  it('is asked for on Android once the channel is there', async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const calls: string[] = []
    native.setNotificationChannelAsync.mockImplementation(async () => {
      calls.push('channel')
      return null
    })
    native.requestPermissionsAsync.mockImplementation(async () => {
      calls.push('ask')
      return permission({})
    })
    expect(await phone.ask()).toBe('no')
    expect(calls).toEqual(['channel', 'ask'])
    expect(native.setNotificationChannelAsync).toHaveBeenCalledWith('reminders', {
      name: 'Reminders',
      importance: 6,
    })
  })
})

describe('a reminder', () => {
  it('is set at its moment, with what the app needs to know it again', async () => {
    await phone.set('live', REMINDER)
    expect(native.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'cybond-reminder.live.a.b',
      content: {
        title: 'Stretch',
        body: 'Starts at 5:30 PM',
        sound: 'default',
        data: {
          kind: 'cybond-reminder',
          mode: 'live',
          eventId: 'a.b',
          startAt: START,
          fireAt: FIRE,
        },
      },
      trigger: { type: 'date', date: FIRE, channelId: 'reminders' },
    })
  })

  it('has its channel on Android, also after a restart', async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    await phone.set('live', REMINDER)
    const [channel] = native.setNotificationChannelAsync.mock.invocationCallOrder
    expect(channel).toBeLessThan(native.scheduleNotificationAsync.mock.invocationCallOrder[0]!)
  })

  it('is not set when its moment came meanwhile, because an iPhone would show it at once', async () => {
    jest.setSystemTime(FIRE - 500)
    await phone.set('live', REMINDER)
    expect(native.scheduleNotificationAsync).not.toHaveBeenCalled()
    expect(native.cancelScheduledNotificationAsync).toHaveBeenCalledWith('cybond-reminder.live.a.b')
  })

  it('is listed for its own mode, and nothing else is', async () => {
    native.getAllScheduledNotificationsAsync.mockResolvedValue([
      request('cybond-reminder.live.a.b'),
      request('cybond-reminder.demo.c'),
      request('cybond-reminder.live.old', { other: 1 }),
      request('made-up'),
    ])
    expect(await phone.list('live')).toEqual([REMINDER])
  })

  it('is listed also when the phone kept no text', async () => {
    const bare = request('cybond-reminder.live.a.b')
    const content = { ...bare.content, title: null, body: null }
    native.getAllScheduledNotificationsAsync.mockResolvedValue([{ ...bare, content }])
    expect(await phone.list('live')).toEqual([{ ...REMINDER, title: '', body: '' }])
  })

  it('is removed by its event', async () => {
    await phone.remove('demo', 'a.b')
    expect(native.cancelScheduledNotificationAsync).toHaveBeenCalledWith('cybond-reminder.demo.a.b')
  })
})

describe('removing all of a mode', () => {
  beforeEach(() => {
    native.getAllScheduledNotificationsAsync.mockResolvedValue(
      ['cybond-reminder.live.a', 'cybond-reminder.live.b', 'cybond-reminder.demo.c', 'x'].map(
        (id) => request(id, null),
      ),
    )
    native.getPresentedNotificationsAsync.mockResolvedValue(
      ['cybond-reminder.live.d', 'cybond-reminder.demo.e', 'y'].map(shown),
    )
  })

  it('takes the set ones and those in the tray, and no others', async () => {
    await phone.removeAll('live')
    expect(native.cancelScheduledNotificationAsync.mock.calls).toEqual([
      ['cybond-reminder.live.a'],
      ['cybond-reminder.live.b'],
    ])
    expect(native.dismissNotificationAsync.mock.calls).toEqual([['cybond-reminder.live.d']])
  })

  it('forgets a tap that nobody took, unless it is of the other mode', async () => {
    lastTap = tap('cybond-reminder.demo.e')
    await phone.removeAll('live')
    expect(lastTap).not.toBeNull()
    await phone.removeAll('demo')
    expect(lastTap).toBeNull()
  })

  it('tries all of them, and then says that one stayed', async () => {
    native.cancelScheduledNotificationAsync.mockRejectedValueOnce(new Error('made-up'))
    await expect(phone.removeAll('live')).rejects.toThrow('made-up')
    expect(native.cancelScheduledNotificationAsync).toHaveBeenCalledTimes(2)
    expect(native.dismissNotificationAsync).toHaveBeenCalledTimes(1)
  })

  it('empties the tray also when the set ones cannot be read', async () => {
    native.getAllScheduledNotificationsAsync.mockRejectedValue(new Error('made-up'))
    await expect(phone.removeAll('live')).rejects.toThrow('made-up')
    expect(native.dismissNotificationAsync).toHaveBeenCalledTimes(1)
  })
})

describe('a tap', () => {
  const stop = jest.fn()
  /** The phone tells of a tap. */
  let tell: (identifier: string) => void

  beforeEach(() => {
    native.addNotificationResponseReceivedListener.mockImplementation((listener) => {
      tell = (identifier) => {
        lastTap = tap(identifier)
        listener(lastTap)
      }
      return { remove: stop }
    })
  })

  it('that opened the closed app is told once', () => {
    lastTap = tap('cybond-reminder.live.a.b')
    const listener = jest.fn()
    phone.onOpened(listener)
    expect(listener.mock.calls).toEqual([[{ mode: 'live', eventId: 'a.b' }]])

    phone.onOpened(listener)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('is told when it comes, also twice for the same event, until it is stopped', () => {
    const listener = jest.fn()
    const end = phone.onOpened(listener)
    tell('cybond-reminder.demo.c')
    tell('cybond-reminder.demo.c')
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalledWith({ mode: 'demo', eventId: 'c' })
    end()
    expect(stop).toHaveBeenCalled()
  })

  it('on something else is left alone', () => {
    const listener = jest.fn()
    phone.onOpened(listener)
    tell('made-up')
    expect(listener).not.toHaveBeenCalled()
    expect(lastTap).not.toBeNull()
  })
})
