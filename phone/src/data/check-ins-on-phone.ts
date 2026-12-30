/**
 * The check-ins on this phone, and whose they are. The one signed in has a queue. What a sign-in
 * leaves behind is put aside before the tokens change, so no queue of the next one can hold it:
 * under the account when the API told which one it is, else for a question to the next person.
 */
import { createQueue } from '@/auth/queue'
import {
  checkInsKey,
  createCheckInQueue,
  type CheckInQueue,
  type CheckInQueueOptions,
} from '@/features/check-in-queue/check-in-queue'
import { readStoredList, storedListText } from '@/features/check-in-queue/stored-list'
import type { KeyValueStore } from '@/storage/key-value'

const LIVE = 'signed-in'
const LIVE_KEY = checkInsKey(LIVE)
const UNKNOWN_KEY = checkInsKey('unknown')
/** The account that is signed in, once the API told. */
const ACCOUNT_KEY = 'cybond.account'

const keyOf = (accountId: string): string => checkInsKey(`id.${accountId}`)

/** Check-ins from before this sign-in that nobody knows the account of. Never sent unasked. */
export interface EarlierCheckIns {
  /** True when there are some to ask about. False until the phone was read. */
  readonly asks: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** The yes: they join the queue, which sends them at its next flush. Rejects when not saved. */
  readonly send: () => Promise<void>
  /** The no: they are deleted. Rejects when they stay, and the question with them. */
  readonly remove: () => Promise<void>
}

export interface SignInCheckIns {
  readonly queue: CheckInQueue
  readonly earlier: EarlierCheckIns
  /** The API told whose sign-in this is: what that account left on this phone goes on. */
  readonly knownAs: (accountId: string) => Promise<void>
}

export interface CheckInsOnPhone {
  /** Once per sign-in. `isCurrent` says whether that one still lasts. */
  open(signIn: Pick<CheckInQueueOptions, 'send' | 'isCurrent'>): SignInCheckIns
  /** The sign-in ended by itself. Its check-ins stay where they are until the next one. */
  stop(): void
  /** Before the tokens change: stops the queue and puts aside what it holds. Rejects if it can't. */
  leave(isCurrent: () => boolean): Promise<void>
}

export function createCheckInsOnPhone(store: KeyValueStore): CheckInsOnPhone {
  const inTurn = createQueue()
  /** Of the sign-in that lasts. None from the moment that it is put aside. */
  let queue: CheckInQueue | undefined

  async function putAside(): Promise<void> {
    const account = await store.getItem(ACCOUNT_KEY)
    const text = await store.getItem(LIVE_KEY)
    if (text !== null) {
      const left = readStoredList(text)
      if (left.waiting.length + left.refused.length + left.unreadable.length > 0) {
        const key = account === null ? UNKNOWN_KEY : keyOf(account)
        const before = readStoredList(await store.getItem(key))
        const both = {
          waiting: [...before.waiting, ...left.waiting],
          refused: [...before.refused, ...left.refused],
          unreadable: [...before.unreadable, ...left.unreadable],
        }
        await store.setItem(key, storedListText(both))
      }
      await store.removeItem(LIVE_KEY)
    }
    if (account !== null) await store.removeItem(ACCOUNT_KEY)
  }

  return {
    open({ send, isCurrent }) {
      const own = createCheckInQueue({ store, account: LIVE, send, isCurrent })
      queue = own
      const listeners = new Set<() => void>()
      let asks = false

      function show(next: boolean): void {
        if (asks === next) return
        asks = next
        listeners.forEach((listener) => listener())
      }

      const forThisSignIn = (job: () => Promise<void>): Promise<void> =>
        inTurn(async () => {
          if (queue !== own || !isCurrent()) throw new Error('This sign-in is over')
          await job()
        })

      async function takeFrom(key: string): Promise<void> {
        const text = await store.getItem(key)
        if (text === null) return
        await own.take(readStoredList(text))
        await store.removeItem(key)
      }

      const answered = (job: () => Promise<void>): Promise<void> =>
        forThisSignIn(async () => {
          await job()
          show(false)
        })

      // When it can't be read now, the next start asks.
      forThisSignIn(async () => show((await store.getItem(UNKNOWN_KEY)) !== null)).catch(
        () => undefined,
      )

      return {
        queue: own,
        earlier: {
          asks: () => asks,
          subscribe(listener) {
            listeners.add(listener)
            return () => void listeners.delete(listener)
          },
          send: () => answered(() => takeFrom(UNKNOWN_KEY)),
          remove: () => answered(() => store.removeItem(UNKNOWN_KEY)),
        },
        knownAs: (accountId) =>
          forThisSignIn(async () => {
            await store.setItem(ACCOUNT_KEY, accountId)
            await takeFrom(keyOf(accountId))
          }),
      }
    },
    stop() {
      void queue?.stop()
    },
    async leave(isCurrent) {
      await queue?.stop()
      await inTurn(async () => {
        // A newer sign-in came first, and has put it aside: what is there now is its own.
        if (!isCurrent()) return
        // First, so that a job that waits for its turn changes nothing, also when this fails.
        queue = undefined
        await putAside()
      })
    },
  }
}
