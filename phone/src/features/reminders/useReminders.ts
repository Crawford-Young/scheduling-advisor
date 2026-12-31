import { useState, useSyncExternalStore } from 'react'

import { useData } from '@/data/DataProvider'
import { useSignedInData } from '@/data/signed-in-context'
import { useProfile } from '@/data/useProfile'

import { demoReminders } from './demo-reminders'
import type { Allowed } from './phone-notifications'
import type { ReminderKeeper, ReminderState } from './reminder-keeper'

export interface Reminders {
  /** False on the web, and with a server that does not send the lead times yet. */
  readonly available: boolean
  /** What the person chose. */
  readonly on: boolean
  /** Null until known. */
  readonly allowed: Allowed | null
  /** Keeps the choice, and asks the phone when it can. */
  readonly turnOn: () => Promise<void>
  /** Removes all of ours. */
  readonly turnOff: () => Promise<void>
}

const NONE: ReminderState = { on: false, allowed: null }
const none = (): ReminderState => NONE
const nothing = (): Promise<void> => Promise.resolve()
const neverChanges = (): (() => void) => () => undefined

/** Those of the sign-in, or of the demo, this screen was mounted in: never those of the next. */
export function useReminderKeeper(): ReminderKeeper | null {
  const { mode } = useData()
  const signedIn = useSignedInData()
  const [keeper] = useState(() =>
    mode === 'demo' ? demoReminders.current() : (signedIn?.reminders ?? null),
  )
  return keeper
}

export function useReminderState(keeper: ReminderKeeper | null): ReminderState {
  return useSyncExternalStore(keeper?.subscribe ?? neverChanges, keeper?.getState ?? none)
}

/** The shared state, for Me. */
export function useReminders(): Reminders {
  const keeper = useReminderKeeper()
  const { on, allowed } = useReminderState(keeper)
  const profile = useProfile()
  return {
    available: keeper !== null && profile.data?.remindersEnabled !== undefined,
    on,
    allowed,
    turnOn: keeper?.turnOn ?? nothing,
    turnOff: keeper?.turnOff ?? nothing,
  }
}
