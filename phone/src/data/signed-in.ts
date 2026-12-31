/**
 * What a signed-in person's data needs: the API with their tokens, and the storage for their week.
 * Both belong to one sign-in. Once it is over, no answer of it is shown and nothing more is kept.
 */
import { Platform } from 'react-native'

import { createApiClient } from '@/api/client'
import { phoneFetch } from '@/api/phone-fetch'
import type { FetchLike } from '@/api/transport'
import { getPhoneAuth, type PhoneAuth } from '@/auth/phone-auth'
import { createQueue } from '@/auth/queue'
import { API_BASE_URL } from '@/config'
import type { CheckInQueue } from '@/features/check-in-queue/check-in-queue'
import type { SessionMark } from '@/auth/tokens'
import {
  getPhoneNotifications,
  type PhoneNotifications,
} from '@/features/reminders/phone-notifications'
import { createReminderHome, type ReminderKeeper } from '@/features/reminders/reminder-keeper'
import { allDone } from '@/storage/all-done'
import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'
import { createKeptMove } from '@/storage/kept-move'
import { createKeptOutbox } from '@/storage/kept-outbox'
import { clearRuns } from '@/storage/kept-runs'
import { createWeekCache } from '@/storage/week-cache'

import { createCheckInsOnPhone, type EarlierCheckIns } from './check-ins-on-phone'
import { createLiveSource, type CybondSource } from './source'

export interface SignedInData {
  readonly source: CybondSource
  readonly store: KeyValueStore
  /** The only one that sends check-ins. It takes none once the sign-in is over. */
  readonly queue: CheckInQueue
  /** What an earlier sign-in left, which needs a yes or a no before anything else happens to it. */
  readonly earlier: EarlierCheckIns
  /** Null on a device without notifications. It sets none once the sign-in is over. */
  readonly reminders: ReminderKeeper | null
}

export interface SignedIn {
  readonly auth: PhoneAuth
  /** For whoever is signed in now: the same for as long as that lasts. The next has its own. */
  readonly openData: () => SignedInData
  /**
   * Removes the kept week, a kept move, the running sessions and the reminders with the choice to
   * have them, after any save that had begun. Messages to Cy that were not sent are put aside for
   * the same account.
   * Rejects when one stays behind, once all were tried: nothing is still being removed then.
   */
  readonly clearData: () => Promise<void>
  /** For a sign-out: also the messages to Cy that were not sent. */
  readonly clearAll: () => Promise<void>
  /** Only the reminders, with the choice to have them. */
  readonly clearReminders: () => Promise<void>
}

export interface SignedInOptions {
  readonly auth: PhoneAuth
  readonly store: KeyValueStore
  readonly fetch: FetchLike
  readonly notifications: PhoneNotifications | null
}

export function createSignedIn({ auth, store, fetch, notifications }: SignedInOptions): SignedIn {
  /**
   * One write at a time. A run that is saved or removed (kept-runs.ts) has its own turn there and
   * waits for one here at each write, so no job here may ever wait for the runs.
   */
  const inTurn = createQueue()
  const checkIns = createCheckInsOnPhone(store)
  const reminders = createReminderHome({ mode: 'live', phone: notifications, store })
  let open: { readonly mark: SessionMark; readonly data: SignedInData } | undefined

  auth.session.beforeChange(() => {
    const mark = auth.session.mark()
    return checkIns.leave(() => auth.session.isCurrent(mark))
  })
  auth.tokens.onExpired(() => checkIns.stop())

  function openFor(isOpen: () => boolean): SignedInData {
    /** Nothing changes once the sign-in is over: what is there is cleared, or the next one's. */
    const write = (change: () => Promise<void>): Promise<void> =>
      inTurn(async () => {
        if (isOpen()) await change()
      })
    /** Who asked belongs to this sign-in: a token of the next one is not for them. */
    async function ownToken(token: () => Promise<string | null>): Promise<string | null> {
      const answer = isOpen() ? await token() : null
      return isOpen() ? answer : null
    }
    const client = createApiClient({
      baseUrl: API_BASE_URL,
      fetch,
      getAccessToken: () => ownToken(() => auth.tokens.getAccessToken()),
      onUnauthorized: (failed) => ownToken(() => auth.tokens.onUnauthorized(failed)),
    })
    const source = createLiveSource(client, isOpen)
    const { queue, earlier, knownAs } = checkIns.open({
      send: (eventId, checkIn) => source.saveCheckIn(eventId, checkIn),
      isCurrent: isOpen,
    })
    return {
      queue,
      earlier,
      reminders: reminders.open(isOpen),
      source: {
        ...source,
        async getProfile(...args) {
          const profile = await source.getProfile(...args)
          // Not kept: the next sign-in is asked about what this one leaves.
          if (profile.ok && profile.data.id) knownAs(profile.data.id).catch(() => undefined)
          return profile
        },
      },
      store: {
        async getItem(key) {
          const text = await store.getItem(key)
          return isOpen() ? text : null
        },
        setItem: (key, value) => write(() => store.setItem(key, value)),
        removeItem: (key) => write(() => store.removeItem(key)),
      },
    }
  }

  async function clearData(): Promise<void> {
    await allDone([
      clearRuns(store, 'live'),
      inTurn(() => createWeekCache(store, 'live').clear()),
      inTurn(() => createKeptMove(store, 'live').clear()),
      inTurn(() => createKeptOutbox(store).putAside()),
      reminders.clear(),
    ])
  }

  return {
    auth,
    openData() {
      const mark = auth.session.mark()
      if (open?.mark !== mark) {
        open = { mark, data: openFor(() => auth.session.isCurrent(mark)) }
      }
      return open.data
    },
    clearData,
    clearAll: () => allDone([clearData(), inTurn(() => createKeptOutbox(store).clear())]),
    clearReminders: reminders.clear,
  }
}

let signedIn: SignedIn | null = null

/** One for the whole app. Null in a browser, which has no safe place for the tokens. */
export function getSignedIn(): SignedIn | null {
  if (Platform.OS === 'web') return null
  return (signedIn ??= createSignedIn({
    auth: getPhoneAuth(),
    store: createAsyncStorageStore(),
    fetch: phoneFetch,
    notifications: getPhoneNotifications(),
  }))
}
