/**
 * Check-ins wait here, on the phone, until the server has answered them (cybond-specs#68). For the
 * live source only: the demo saves its check-ins itself.
 *
 * It starts nothing on its own and has no timers: whoever owns it calls `flush`, and again at the
 * `retryAt` the flush answers.
 */
import type { SaveCheckInRequest, SaveCheckInResponse } from '@/api/contract'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import type { KeyValueStore } from '@/storage/key-value'

import {
  readStoredList,
  requestSchema,
  storedListText,
  type RefusedCheckIn,
  type StoredList,
  type WaitingCheckIn,
} from './stored-list'

export type { RefusedCheckIn, WaitingCheckIn }

type WithoutMoment<T> = T extends unknown ? Omit<T, 'checkedInAt'> : never
/** What the person entered. The queue adds the moment. */
export type TappedCheckIn = WithoutMoment<SaveCheckInRequest>

export interface CheckInList extends StoredList {
  /** False until the phone's storage has been read: an empty list then says nothing. */
  readonly loaded: boolean
}

export interface SentCheckIn extends SaveCheckInResponse {
  readonly eventId: string
}

export interface FlushResult {
  readonly sent: readonly SentCheckIn[]
  /** Refused in this round: load their events again. `list().refused` holds all to be shown. */
  readonly refused: readonly RefusedCheckIn[]
  /**
   * Why the round ended before its end, or null. `storage`: the list could not be read.
   * `closed`: the queue was stopped.
   */
  readonly stopped: 'offline' | 'unauthorized' | 'rate_limited' | 'storage' | 'closed' | null
  /** When to flush again, in epoch ms. Null when no time helps: nothing waits, or sign in first. */
  readonly retryAt: number | null
}

export interface FlushOptions {
  /**
   * Don't wait out the pause after no network or a server error: the network is back, the app came
   * to the front, the person asked or just checked in. A pause the server asked for (429) stays.
   */
  readonly retryNow?: boolean
}

export interface CheckInQueue {
  /** Resolves once the check-in is on the phone's disk. Rejects when it was not saved. */
  enqueue(eventId: string, tapped: TappedCheckIn): Promise<void>
  /** Sends what waits. Never rejects. A call during a round joins it. */
  flush(options?: FlushOptions): Promise<FlushResult>
  /** The same object until something changes. */
  readonly list: () => CheckInList
  readonly subscribe: (listener: () => void) => () => void
  /** The person has seen this refusal. Never rejects. */
  readonly dismiss: (refusal: RefusedCheckIn) => Promise<void>
  /** Forgets everything of this account, unsent check-ins too: ask the person first. */
  clear(): Promise<void>
  /**
   * Before another account's queue, or a new one for this account, is made: wait for it. The disk
   * is then no longer touched, and an answer still on its way counts for nothing.
   */
  stop(): Promise<void>
}

export interface CheckInQueueOptions {
  readonly store: KeyValueStore
  /** Whose check-ins these are: the same text at every sign-in of a person, and nobody else's. */
  readonly account: string
  readonly send: CybondSource['saveCheckIn']
  readonly now?: () => Date
}

const MS_PER_SECOND = 1000
const FIRST_PAUSE_MS = 5_000
const LONGEST_PAUSE_MS = 300_000
/** How far ahead of its clock the server takes a tap as "now" (MAX_MINUTES_AHEAD there). */
const MAX_AHEAD_MS = 300_000
/** 400, 404 and 409 by contract. The other three are faults of the request: no repeat helps. */
const FINAL_STATUSES: readonly (number | undefined)[] = [400, 404, 409, 405, 413, 415]

const OFFLINE: ApiFailure = { kind: 'offline' }

interface Pause {
  readonly failures: number
  readonly from: number
  readonly until: number
  /** Asked for by the server. */
  readonly firm: boolean
}

/**
 * The moment to send for a tap: its own, or 1 ms after an earlier waiting tap for the same event
 * when the clock gives it no later one, since the server keeps the later moment. A tap further
 * ahead than the server accepts came from a wrong clock and is not followed.
 */
function momentFor(tappedAt: number, eventId: string, waiting: readonly WaitingCheckIn[]): string {
  const earlier = waiting
    .filter((entry) => entry.eventId === eventId)
    .map((entry) => Date.parse(entry.checkIn.checkedInAt))
  const latest = Math.max(...earlier)
  const follows = latest >= tappedAt && latest - tappedAt <= MAX_AHEAD_MS
  return new Date(follows ? latest + 1 : tappedAt).toISOString()
}

export function createCheckInQueue(options: CheckInQueueOptions): CheckInQueue {
  const { store, account, send, now = () => new Date() } = options
  const key = `cybond.check-ins.${account}`
  const listeners = new Set<() => void>()
  const clock = (): number => now().getTime()

  let list: CheckInList = { loaded: false, waiting: [], refused: [], unreadable: [] }
  let sending: WaitingCheckIn | undefined
  let stopped = false
  let round: Promise<FlushResult> | undefined
  let retryNow = false
  // In memory only: opening the app again tries at once.
  let roundPause: Pause | undefined
  const pauses = new WeakMap<WaitingCheckIn, Pause>()

  let last: Promise<unknown> = Promise.resolve()
  /** Whatever reads or changes the list runs alone, in the order it was asked for. */
  function alone<T>(work: () => Promise<T>): Promise<T> {
    const done = last.then(work)
    last = done.catch(() => undefined)
    return done
  }

  function show(next: CheckInList): void {
    list = next
    listeners.forEach((listener) => listener())
  }

  const write = (next: CheckInList): Promise<void> => store.setItem(key, storedListText(next))

  /**
   * An event's newest check-in replaces the older ones that wait, whether or not an attempt to
   * send them was made: the server lets the later moment win, so the person's last word does. Only
   * the one on its way now stays until its answer, and the newer one is sent after it.
   */
  function withoutReplaced(current: CheckInList): CheckInList {
    const newest = new Map(current.waiting.map((entry) => [entry.eventId, entry]))
    const waiting = current.waiting.filter(
      (entry) => entry === sending || entry === newest.get(entry.eventId),
    )
    return waiting.length === current.waiting.length ? current : { ...current, waiting }
  }

  async function load(): Promise<void> {
    if (list.loaded) return
    const stored = readStoredList(await store.getItem(key))
    show(withoutReplaced({ loaded: true, ...stored }))
  }

  /**
   * A change that holds even when it can't be written: the disk then has an older list until the
   * next write, and at worst a check-in is sent, or a refusal told, once more.
   */
  function change(next: (current: CheckInList) => CheckInList): Promise<void> {
    return alone(async () => {
      const changed = next(list)
      if (stopped || changed === list) return
      show(changed)
      await write(changed).catch(() => undefined)
    })
  }

  /** The change an answer makes. Until it runs, the one on its way can't be replaced. */
  const settle = (next: (current: CheckInList) => CheckInList): Promise<void> =>
    change((current) => {
      sending = undefined
      return next(current)
    })

  function pauseAfter(before: Pause | undefined, failure: ApiFailure): Pause {
    const failures = (before?.failures ?? 0) + 1
    const from = clock()
    const pause =
      failure.retryAfterSec === undefined
        ? Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), LONGEST_PAUSE_MS)
        : failure.retryAfterSec * MS_PER_SECOND
    return { failures, from, until: from + pause, firm: failure.kind === 'rate_limited' }
  }

  /** When a pause ends, or now. One that starts in the future is from before the clock was set. */
  function endOf(pause: Pause | undefined): number {
    const at = clock()
    return pause === undefined || at < pause.from ? at : Math.max(at, pause.until)
  }

  const holds = (pause: Pause | undefined): boolean =>
    (pause?.firm === true || !retryNow) && endOf(pause) > clock()

  function nextTry(): number | null {
    if (list.waiting.length === 0) return null
    const first = Math.min(...list.waiting.map((entry) => endOf(pauses.get(entry))))
    return Math.max(first, endOf(roundPause))
  }

  async function sendRound(): Promise<FlushResult> {
    const tried = new Set<WaitingCheckIn>()
    const sent: SentCheckIn[] = []
    const refused: RefusedCheckIn[] = []

    function end(why: FlushResult['stopped']): FlushResult {
      round = undefined
      const noTimeHelps = why === 'unauthorized' || why === 'storage' || why === 'closed'
      return { sent, refused, stopped: why, retryAt: noTimeHelps ? null : nextTry() }
    }

    /** The next one to send, or how the round ended: decided in one step, so none is missed. */
    const pick = async (): Promise<WaitingCheckIn | FlushResult> => {
      if (stopped) return end('closed')
      try {
        await load()
      } catch {
        return end('storage')
      }
      sending = holds(roundPause)
        ? undefined
        : list.waiting.find((entry) => !tried.has(entry) && !holds(pauses.get(entry)))
      return sending ?? end(null)
    }

    for (;;) {
      const entry = await alone(pick)
      if ('sent' in entry) return entry
      tried.add(entry)
      const answer = await send(entry.eventId, entry.checkIn).catch((): ApiResult<never> => ({
        ok: false,
        error: OFFLINE,
      }))
      if (stopped) return end('closed')

      const without = (current: CheckInList): CheckInList => ({
        ...current,
        waiting: current.waiting.filter((other) => other !== entry),
      })
      if (answer.ok) {
        roundPause = undefined
        sent.push({ eventId: entry.eventId, ...answer.data })
        await settle(without)
        continue
      }

      const { error } = answer
      if (error.kind === 'refused' && FINAL_STATUSES.includes(error.status)) {
        roundPause = undefined
        const refusal = { ...entry, ...(error.code !== undefined && { code: error.code }) }
        refused.push(refusal)
        // Not in the list any more: cleared while the answer was on its way.
        await settle((current) =>
          current.waiting.includes(entry)
            ? { ...without(current), refused: [...current.refused, refusal] }
            : current,
        )
        continue
      }

      await settle(withoutReplaced)
      if (error.kind === 'unauthorized') return end(error.kind)
      if (error.kind === 'offline' || error.kind === 'rate_limited') {
        roundPause = pauseAfter(roundPause, error)
        return end(error.kind)
      }
      roundPause = undefined
      pauses.set(entry, pauseAfter(pauses.get(entry), error))
    }
  }

  // Read early, so the count is there; a failure shows at the next call that needs the list.
  alone(load).catch(() => undefined)

  return {
    async enqueue(eventId, tapped) {
      if (stopped) throw new Error('The check-in queue is stopped')
      const tappedAt = clock()
      await alone(async () => {
        await load()
        const checkedInAt = momentFor(tappedAt, eventId, list.waiting)
        // Held to what a later start can read back.
        const checkIn = requestSchema.parse({ ...tapped, checkedInAt })
        const next = withoutReplaced({
          ...list,
          waiting: [...list.waiting, { eventId, checkIn }],
        })
        await write(next)
        show(next)
      })
    },

    flush({ retryNow: atOnce = false } = {}) {
      retryNow = atOnce || (round !== undefined && retryNow)
      round ??= sendRound()
      return round
    },

    list: () => list,

    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },

    dismiss: (refusal) =>
      change((current) => ({
        ...current,
        refused: current.refused.filter((other) => other !== refusal),
      })),

    async clear() {
      if (stopped) throw new Error('The check-in queue is stopped')
      await alone(async () => {
        await store.removeItem(key)
        show({ loaded: true, waiting: [], refused: [], unreadable: [] })
      })
    },

    async stop() {
      stopped = true
      await alone(async () => undefined)
    },
  }
}
