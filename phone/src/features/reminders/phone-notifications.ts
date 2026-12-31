/** The reminders the phone itself shows. The only file that imports expo-notifications. */
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import { z } from 'zod'

import { allDone } from '@/storage/all-done'
import type { CacheMode } from '@/storage/week-cache'

/** `no`: only the phone's settings can change it. */
export type Allowed = 'yes' | 'ask' | 'no'

export interface PlannedReminder {
  readonly eventId: string
  readonly startAt: string
  readonly fireAtMs: number
  readonly title: string
  readonly body: string
}

/** One the phone has scheduled. */
export type SetReminder = PlannedReminder

export interface OpenedNotification {
  readonly mode: CacheMode
  readonly eventId: string
}

export interface PhoneNotifications {
  readonly allowed: () => Promise<Allowed>
  /** Makes the Android channel first: Android 13 asks nothing without one. */
  readonly ask: () => Promise<Allowed>
  readonly list: (mode: CacheMode) => Promise<readonly SetReminder[]>
  readonly set: (mode: CacheMode, reminder: PlannedReminder) => Promise<void>
  readonly remove: (mode: CacheMode, eventId: string) => Promise<void>
  /** The scheduled ones and those in the tray. */
  readonly removeAll: (mode: CacheMode) => Promise<void>
  /**
   * The tap that opened or woke the app, once; also the one from a closed app. Returns how to stop.
   */
  readonly onOpened: (listener: (opened: OpenedNotification) => void) => () => void
}

const KIND = 'cybond-reminder'
const CHANNEL = 'reminders'
/** An iPhone counts in whole seconds, and shows one without any time left at once. */
const SHORTEST_WAIT_MS = 1000

const identifierOf = (mode: CacheMode, eventId: string): string => `${KIND}.${mode}.${eventId}`
const ours = /^cybond-reminder\.(live|demo)\.(.+)$/s
const keptData = z.object({ startAt: z.string(), fireAt: z.number() })

/** Null for a notification that is not one of ours. */
function openedFrom(identifier: string): OpenedNotification | null {
  const [, mode, eventId] = ours.exec(identifier) ?? []
  return eventId === undefined ? null : { mode: mode as CacheMode, eventId }
}

const isOf =
  (mode: CacheMode) =>
  (identifier: string): boolean =>
    openedFrom(identifier)?.mode === mode

function allowedFrom(answer: Notifications.NotificationPermissionsStatus): Allowed {
  const { granted, canAskAgain, ios } = answer
  if (granted || ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL) return 'yes'
  return canAskAgain ? 'ask' : 'no'
}

async function makeChannel(): Promise<void> {
  if (Platform.OS !== 'android') return
  // Making it again changes nothing.
  await Notifications.setNotificationChannelAsync(CHANNEL, {
    name: 'Reminders',
    importance: Notifications.AndroidImportance.HIGH,
  })
}

async function removeSet(isGoing: (identifier: string) => boolean): Promise<void> {
  const set = await Notifications.getAllScheduledNotificationsAsync()
  const going = set.map(({ identifier }) => identifier).filter(isGoing)
  await allDone(going.map((id) => Notifications.cancelScheduledNotificationAsync(id)))
}

async function removeShown(isGoing: (identifier: string) => boolean): Promise<void> {
  const shown = await Notifications.getPresentedNotificationsAsync()
  const going = shown.map(({ request }) => request.identifier).filter(isGoing)
  await allDone(going.map((id) => Notifications.dismissNotificationAsync(id)))
}

/** The last tap, if it is on one of ours and nobody took it yet. The phone keeps it until then. */
function takeTap(isWanted: (identifier: string) => boolean): OpenedNotification | null {
  const identifier = Notifications.getLastNotificationResponse()?.notification.request.identifier
  if (identifier === undefined || !isWanted(identifier)) return null
  Notifications.clearLastNotificationResponse()
  return openedFrom(identifier)
}

function createPhoneNotifications(): PhoneNotifications {
  Notifications.setNotificationHandler({
    handleNotification: () =>
      Promise.resolve({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
  })

  return {
    allowed: async () => allowedFrom(await Notifications.getPermissionsAsync()),
    async ask() {
      await makeChannel()
      const wanted = { allowAlert: true, allowSound: true, allowBadge: false }
      return allowedFrom(await Notifications.requestPermissionsAsync({ ios: wanted }))
    },
    async list(mode) {
      const set = await Notifications.getAllScheduledNotificationsAsync()
      return set.flatMap(({ identifier, content }) => {
        const opened = openedFrom(identifier)
        const data = keptData.safeParse(content.data).data
        if (opened?.mode !== mode || data === undefined) return []
        const { startAt, fireAt: fireAtMs } = data
        const [title, body] = [content.title ?? '', content.body ?? '']
        return [{ eventId: opened.eventId, startAt, fireAtMs, title, body }]
      })
    },
    async set(mode, { eventId, startAt, fireAtMs, title, body }) {
      const identifier = identifierOf(mode, eventId)
      await makeChannel()
      if (fireAtMs - Date.now() < SHORTEST_WAIT_MS) {
        await Notifications.cancelScheduledNotificationAsync(identifier)
        return
      }
      await Notifications.scheduleNotificationAsync({
        identifier,
        content: {
          title,
          body,
          sound: 'default',
          data: { kind: KIND, mode, eventId, startAt, fireAt: fireAtMs },
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: fireAtMs,
          channelId: CHANNEL,
        },
      })
    },
    remove: (mode, eventId) =>
      Notifications.cancelScheduledNotificationAsync(identifierOf(mode, eventId)),
    async removeAll(mode) {
      takeTap(isOf(mode))
      const set = removeSet(isOf(mode))
      // Only then the tray: one may have been shown meanwhile.
      const shown = set.catch(() => undefined).then(() => removeShown(isOf(mode)))
      await allDone([set, shown])
    },
    onOpened(listener) {
      const tell = (): void => {
        const opened = takeTap((identifier) => openedFrom(identifier) !== null)
        if (opened !== null) listener(opened)
      }
      // The phone remembers a tap before it tells of it, so both ways take the same one.
      const taps = Notifications.addNotificationResponseReceivedListener(tell)
      tell()
      return () => taps.remove()
    },
  }
}

const phone = createPhoneNotifications()

/** One for the whole app. Null on the web, which has its own file. */
export function getPhoneNotifications(): PhoneNotifications | null {
  return phone
}
