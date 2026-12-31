/** For tests only: a phone's notifications, in memory. */
import type { CacheMode } from '@/storage/week-cache'

import type {
  Allowed,
  OpenedNotification,
  PhoneNotifications,
  PlannedReminder,
} from './phone-notifications'

export interface FakeNotifications extends PhoneNotifications {
  /** What is set, by mode and event: `live.<id>`. */
  readonly scheduled: Map<string, PlannedReminder>
  /** What is in the tray, named the same way. */
  readonly tray: Set<string>
  permission: Allowed
  /** What the person answers when asked. */
  answer: Allowed
  /** How often each thing was done, in order: `set live.<id>`. */
  readonly calls: string[]
  /** The calls that fail, by name: `set live.<id>`, `list`, `removeAll live`. */
  readonly broken: Set<string>
  /** Called before each write ends. */
  onWrite: (() => void | Promise<void>) | null
  /** The person taps one. */
  tap(opened: OpenedNotification): void
}

export function createFakeNotifications(): FakeNotifications {
  const listeners = new Set<(opened: OpenedNotification) => void>()
  let waiting: OpenedNotification | null = null
  const nameOf = (mode: CacheMode, eventId: string): string => `${mode}.${eventId}`
  const isOf = (mode: CacheMode, name: string): boolean => name.startsWith(`${mode}.`)

  /** Takes a moment, as the phone does. */
  async function call(name: string): Promise<void> {
    fake.calls.push(name)
    await Promise.resolve()
    if (fake.broken.has(name)) throw new Error(`made-up: ${name}`)
  }
  async function write(name: string, change: () => void): Promise<void> {
    await call(name)
    await fake.onWrite?.()
    change()
  }

  const fake: FakeNotifications = {
    scheduled: new Map(),
    tray: new Set(),
    permission: 'ask',
    answer: 'yes',
    calls: [],
    broken: new Set(),
    onWrite: null,
    async allowed() {
      await call('allowed')
      return fake.permission
    },
    async ask() {
      await call('ask')
      if (fake.permission === 'ask') fake.permission = fake.answer
      return fake.permission
    },
    async list(mode) {
      await call('list')
      return [...fake.scheduled].filter(([name]) => isOf(mode, name)).map(([, set]) => set)
    },
    set: (mode, reminder) =>
      write(`set ${nameOf(mode, reminder.eventId)}`, () => {
        fake.scheduled.set(nameOf(mode, reminder.eventId), reminder)
      }),
    remove: (mode, eventId) =>
      write(`remove ${nameOf(mode, eventId)}`, () => {
        fake.scheduled.delete(nameOf(mode, eventId))
      }),
    removeAll: (mode) =>
      write(`removeAll ${mode}`, () => {
        for (const name of fake.scheduled.keys()) {
          if (isOf(mode, name)) fake.scheduled.delete(name)
        }
        for (const name of fake.tray) if (isOf(mode, name)) fake.tray.delete(name)
        if (waiting?.mode === mode) waiting = null
      }),
    onOpened(listener) {
      listeners.add(listener)
      const opened = waiting
      waiting = null
      if (opened !== null) listener(opened)
      return () => listeners.delete(listener)
    },
    tap(opened) {
      if (listeners.size === 0) waiting = opened
      for (const listener of listeners) listener(opened)
    },
  }
  return fake
}
