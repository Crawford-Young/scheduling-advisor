/**
 * The reminders of one sign-in, or of one visit to the demo: whether the person wants them, and
 * that the phone has the right ones set. Once it is over, nothing is put back.
 */
import { createStore } from 'zustand/vanilla'

import { createQueue } from '@/auth/queue'
import { allDone } from '@/storage/all-done'
import type { KeyValueStore } from '@/storage/key-value'
import type { CacheMode } from '@/storage/week-cache'

import type { Allowed, PhoneNotifications } from './phone-notifications'
import { changesFor, type Loaded } from './plan'

const ON = 'on'

export interface ReminderState {
  /** What the person chose. */
  readonly on: boolean
  /**
   * Null until known, and while the phone asks. While on, a phone that could still ask counts as
   * `no`: it was asked, and only its settings or another switch to on can change it.
   */
  readonly allowed: Allowed | null
}

/** None of its calls rejects: what failed is repaired by the next sync. */
export interface ReminderKeeper {
  readonly getState: () => ReminderState
  readonly subscribe: (listener: () => void) => () => void
  /** Reads what the person chose before. */
  readonly start: () => Promise<void>
  /** Asks the phone again whether it shows them, and syncs. For when the app comes to the front. */
  readonly look: () => Promise<void>
  readonly turnOn: () => Promise<void>
  readonly turnOff: () => Promise<void>
  /** What is loaded now. The reminders follow it from here on. */
  readonly follow: (loaded: Loaded) => void
}

export interface ReminderHome {
  /** Null on a device without notifications. `isOpen` turns false when it is over, for good. */
  readonly open: (isOpen: () => boolean) => ReminderKeeper | null
  /**
   * Removes the reminders, also those in the tray, and the choice, after any write that had begun.
   * Call it once `isOpen` is false. Rejects when something stays behind, once all was tried.
   */
  readonly clear: () => Promise<void>
}

export interface ReminderHomeOptions {
  readonly mode: CacheMode
  readonly phone: PhoneNotifications | null
  readonly store: KeyValueStore
}

/** Whether it went through. */
async function tried(job: Promise<void>): Promise<boolean> {
  try {
    await job
    return true
  } catch {
    return false
  }
}

export function createReminderHome({ mode, phone, store }: ReminderHomeOptions): ReminderHome {
  const key = `cybond.reminders.${mode}`
  /** One job at a time, over all who were ever open: the clearing waits for the last write. */
  const inTurn = createQueue()

  function openFor(notifications: PhoneNotifications, isOpen: () => boolean): ReminderKeeper {
    const state = createStore<ReminderState>()(() => ({ on: false, allowed: null }))
    const { getState, setState } = state
    let latest: Loaded | null = null
    let isWaiting = false
    /** Android forgets them at a force stop, and lists them all the same. */
    let isSetSinceStart = false
    let asks = 0
    let asking = 0
    let choices = 0

    const maySet = (): boolean => isOpen() && getState().on && getState().allowed === 'yes'

    async function sync(loaded: Loaded): Promise<void> {
      const current = await notifications.list(mode)
      const { set, remove } = changesFor(
        { ...loaded, nowMs: Date.now(), again: !isSetSinceStart },
        current,
      )
      const writes = [
        // First, to make room for the others.
        ...remove.map((eventId) => () => notifications.remove(mode, eventId)),
        ...set.map((reminder) => () => notifications.set(mode, reminder)),
      ]
      let isAllDone = true
      for (const write of writes) {
        // It can be over, or turned off, since the last one.
        if (!maySet()) return
        if (!(await tried(write()))) isAllDone = false
      }
      if (isAllDone) isSetSinceStart = true
    }

    /** Several that wait become one, with what is loaded when its turn comes. */
    function syncSoon(): void {
      if (isWaiting) return
      isWaiting = true
      const job = inTurn(async () => {
        isWaiting = false
        if (latest !== null && maySet()) await sync(latest)
      })
      void tried(job)
    }

    async function read(answer: Promise<Allowed>): Promise<Allowed | null> {
      const allowed = await answer.catch(() => null)
      return allowed === 'ask' && getState().on ? 'no' : allowed
    }

    async function look(): Promise<void> {
      if (asking > 0) return
      const before = asks
      const allowed = await read(notifications.allowed())
      // The person was asked meanwhile, and that answer is the newer one.
      if (asks !== before) return
      setState({ allowed })
      syncSoon()
    }

    const removeOurs = (): Promise<void> => notifications.removeAll(mode)

    return {
      getState,
      subscribe: state.subscribe,
      look,
      async start() {
        const before = choices
        let on: boolean | null = null
        const wasRead = await tried(
          store.getItem(key).then((kept) => {
            on = kept === ON
          }),
        )
        // The person was faster.
        if (choices === before) setState({ on: on === true })
        await look()
        if (!wasRead) return
        // What the last switch to off could not remove.
        const job = inTurn(async () => {
          if (isOpen() && !getState().on) await removeOurs()
        })
        await tried(job)
      },
      async turnOn() {
        choices += 1
        asks += 1
        asking += 1
        setState(({ allowed }) => ({ on: true, allowed: allowed === 'yes' ? allowed : null }))
        const kept = inTurn(async () => {
          if (isOpen()) await store.setItem(key, ON)
        })
        const allowed = await read(notifications.ask())
        asking -= 1
        setState({ allowed })
        syncSoon()
        await tried(kept)
      },
      async turnOff() {
        choices += 1
        setState({ on: false })
        const job = inTurn(async () => {
          if (isOpen()) await allDone([store.removeItem(key), removeOurs()])
        })
        await tried(job)
      },
      follow(loaded) {
        latest = loaded
        syncSoon()
      },
    }
  }

  return {
    open: (isOpen) => (phone === null ? null : openFor(phone, isOpen)),
    clear: () =>
      inTurn(() =>
        allDone([store.removeItem(key), ...(phone === null ? [] : [phone.removeAll(mode)])]),
      ),
  }
}
