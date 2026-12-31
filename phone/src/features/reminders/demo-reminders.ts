/** The reminders of the demo. Those of a person belong to their sign-in (`data/signed-in.ts`). */
import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'

import { getPhoneNotifications, type PhoneNotifications } from './phone-notifications'
import { createReminderHome, type ReminderKeeper } from './reminder-keeper'

export interface DemoReminders {
  /** The same until `clear`. Null on a device without notifications. */
  readonly current: () => ReminderKeeper | null
  /** The demo is over from the moment of this call. Rejects when something stays behind. */
  readonly clear: () => Promise<void>
}

export function createDemoReminders(
  store: KeyValueStore,
  phone: PhoneNotifications | null,
): DemoReminders {
  const home = createReminderHome({ mode: 'demo', phone, store })
  let visit = 0
  const enter = (): ReminderKeeper | null => {
    const mine = visit
    return home.open(() => visit === mine)
  }
  let keeper = enter()

  return {
    current: () => keeper,
    clear() {
      visit += 1
      keeper = enter()
      return home.clear()
    },
  }
}

export const demoReminders = createDemoReminders(createAsyncStorageStore(), getPhoneNotifications())
