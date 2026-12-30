/**
 * Check-ins wait here, on the phone, until the server has answered them (cybond-specs#68). For the
 * live source only: the demo saves its check-ins itself.
 *
 * It starts nothing on its own and has no timers: whoever owns it calls `flush`, and again at the
 * `retryAt` the flush answers.
 */
import type { SaveCheckInRequest, SaveCheckInResponse } from '@/api/contract'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import type { CheckIn } from '@/pure/types'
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

/**
 * `session_check_in_exists`, the server's own code: a session check-in of the event waits or is
 * on its way, and a yes or no doesn't replace its results. The yes or no was not taken.
 */
export type EnqueueResult =
  { readonly ok: true } | { readonly ok: false; readonly code: 'session_check_in_exists' }

/**
 * A check-in the server is done with; it isn't sent again. `kept_newer` means the person's answer
 * was NOT kept: `checkIn` is the other, newer one the server holds. A session check-in answered so
 * is in both places: here, to load its event again, and in `list().refused` with the code
 * `kept_newer`, so its results are not lost. Only when the one kept says the same is it just here.
 */
export interface SentCheckIn extends SaveCheckInResponse {
  readonly eventId: string
}

/** A final answer: the server is done with this check-in, and it isn't sent again. */
export interface CheckInAnswer {
  readonly eventId: string
  /** The same object as in the list. */
  readonly request: SaveCheckInRequest
  /** What the server holds now, or null when it refused the request. */
  readonly held: SaveCheckInResponse | null
}

export interface FlushResult {
  readonly sent: readonly SentCheckIn[]
  /** Refused in this round: load their events again. `list().refused` holds all to be shown. */
  readonly refused: readonly RefusedCheckIn[]
  /**
   * Why the round ended before its end, or null. `storage`: the list could not be read.
   * `unauthorized`: the server said so, or the account isn't the current one. `closed`: the queue
   * was stopped.
   */
  readonly stopped: 'offline' | 'unauthorized' | 'rate_limited' | 'storage' | 'closed' | null
  /** When to flush again, in epoch ms. Null when no time helps: nothing waits, or sign in first. */
  readonly retryAt: number | null
}

export interface FlushOptions {
  /**
   * Don't wait out the pause after no network or a server error: the network is back, the app came
   * to the front, the person asked or just checked in. A pause the server asked for (429) stays.
   * Asked for during a request that then finds no network, it is tried once more in that round.
   */
  readonly retryNow?: boolean
}

export interface CheckInQueue {
  /** Resolves once the check-in is on the phone's disk, or not taken. Rejects when not saved. */
  enqueue(eventId: string, tapped: TappedCheckIn): Promise<EnqueueResult>
  /** Sends what waits. No failing `send` or listener rejects it. A call during a round joins it. */
  flush(options?: FlushOptions): Promise<FlushResult>
  /** The same object until something changes. */
  readonly list: () => CheckInList
  readonly subscribe: (listener: () => void) => () => void
  /**
   * Told of each final answer as it comes, whoever began the round. The check-in stays in
   * `list().waiting` until every listener is done, so one can put the answer in its place first.
   */
  readonly onAnswer: (listener: (answer: CheckInAnswer) => void | Promise<void>) => () => void
  /** Told of each round once, when it begins, whoever began it: for its `retryAt`. */
  readonly onRound: (listener: (round: Promise<FlushResult>) => void) => () => void
  /** The person has seen this refusal. Never rejects. */
  readonly dismiss: (refusal: RefusedCheckIn) => Promise<void>
  /** Forgets everything in `list().unreadable`, and nothing else. Never rejects. */
  readonly dismissUnreadable: () => Promise<void>
  /** Forgets everything of this account, unsent check-ins too: ask the person first. */
  clear(): Promise<void>
  /**
   * Call it before another person's token can be used, so before their sign-in, and wait for it
   * before another queue for this account is made. The disk is then no longer touched, and an
   * answer still on its way counts for nothing.
   */
  stop(): Promise<void>
  /**
   * Takes over an older list, in front of its own and each entry with its own moment. Rejects when
   * it could not be saved, or once stopped.
   */
  take(older: StoredList): Promise<void>
}

export interface CheckInQueueOptions {
  readonly store: KeyValueStore
  /** Whose check-ins these are: the same text at every sign-in of a person, and nobody else's. */
  readonly account: string
  /** Sends with the token of `account`, and no one else's. */
  readonly send: CybondSource['saveCheckIn']
  /**
   * Whether `account` is the one signed in, so the one whose token `send` uses. Asked right before
   * each request and again at its answer: false drops nothing and ends the round.
   */
  readonly isCurrent: () => boolean
  readonly now?: () => Date
}

const MS_PER_SECOND = 1000
const FIRST_PAUSE_MS = 5_000
const LONGEST_PAUSE_MS = 300_000
/** The bounds of a pause the server asks for. */
const SHORTEST_ASKED_MS = 5_000
const LONGEST_ASKED_MS = 900_000
/** When a check-in whose answers can't be read is stuck: so many, over so long. */
const STUCK_ANSWERS = 10
const STUCK_AFTER_MS = 86_400_000
/** How far ahead of its clock the server takes a tap as "now" (MAX_MINUTES_AHEAD there). */
const MAX_AHEAD_MS = 300_000
/** 400, 404 and 409 by contract. The other three are faults of the request: no repeat helps. */
const FINAL_STATUSES: readonly (number | undefined)[] = [400, 404, 409, 405, 413, 415]

const failed = (kind: 'offline' | 'unauthorized'): ApiResult<never> => ({
  ok: false,
  error: { kind },
})

interface Pause {
  readonly failures: number
  readonly from: number
  readonly until: number
  /** Asked for by the server. */
  readonly firm: boolean
}

/**
 * The moment to send for a tap: its own, or 1 ms after an earlier waiting tap for the same event
 * when the clock gives it no later one, since the server keeps the later moment. That is only done
 * while the result is no further ahead of the clock than the server accepts. Past that, the clock
 * was set back a lot and the new tap keeps its own, earlier moment: it still replaces the waiting
 * one here, but if that one had reached the server unnoticed, the server keeps it (`kept_newer`).
 */
function momentFor(tappedAt: number, eventId: string, waiting: readonly WaitingCheckIn[]): string {
  const earlier = waiting
    .filter((entry) => entry.eventId === eventId)
    .map((entry) => Date.parse(entry.checkIn.checkedInAt))
  const latest = Math.max(...earlier)
  const follows = latest >= tappedAt && latest - tappedAt < MAX_AHEAD_MS
  return new Date(follows ? latest + 1 : tappedAt).toISOString()
}

/** Whether the server's check-in has the kind, the moment and the results of the one sent. */
function saysTheSame(held: CheckIn, sent: SaveCheckInRequest): boolean {
  // Read as a request, so both have their fields in one order.
  const same = requestSchema.safeParse(held).data
  return (
    same?.kind === 'session' &&
    sent.kind === 'session' &&
    Date.parse(same.checkedInAt) === Date.parse(sent.checkedInAt) &&
    JSON.stringify(same.results) === JSON.stringify(sent.results)
  )
}

/** The entry after one more answer to it that could not be read. */
function withUnreadableAnswer(entry: WaitingCheckIn, at: number): WaitingCheckIn {
  if (entry.stuck) return entry
  const before = entry.unreadableAnswers ?? { count: 0, since: at }
  const answers = { count: before.count + 1, since: Math.min(before.since, at) }
  const stuck = answers.count >= STUCK_ANSWERS && at - answers.since >= STUCK_AFTER_MS
  return { ...entry, unreadableAnswers: answers, ...(stuck && { stuck }) }
}

/** Where an account's list is kept. */
export const checkInsKey = (account: string): string => `cybond.check-ins.${account}`

interface Listeners<T extends readonly unknown[]> {
  readonly add: (listener: (...news: T) => void | Promise<void>) => () => void
  /** Calls them all at once, and is done when they are. Never rejects. */
  readonly tell: (...news: T) => Promise<unknown>
}

function createListeners<T extends readonly unknown[]>(): Listeners<T> {
  const listeners = new Set<(...news: T) => void | Promise<void>>()
  return {
    add(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    // Settled: a screen that can't draw must not stop the sending, nor the other listeners.
    tell: (...news) =>
      Promise.allSettled([...listeners].map(async (listener) => listener(...news))),
  }
}

export function createCheckInQueue(options: CheckInQueueOptions): CheckInQueue {
  const { store, account, send, isCurrent, now = () => new Date() } = options
  const key = checkInsKey(account)
  const changes = createListeners<[]>()
  const answers = createListeners<[CheckInAnswer]>()
  const rounds = createListeners<[Promise<FlushResult>]>()
  const clock = (): number => now().getTime()

  let list: CheckInList = { loaded: false, waiting: [], refused: [], unreadable: [] }
  let sending: WaitingCheckIn | undefined
  let stopped = false
  let round: Promise<FlushResult> | undefined
  let retryNow = false
  /** `retryNow` was asked for since the last request began. */
  let askedAgain = false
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
    void changes.tell()
  }

  const write = async (next: CheckInList): Promise<void> => store.setItem(key, storedListText(next))

  /**
   * An event's newest check-in replaces the older ones that wait, whether or not an attempt to
   * send them was made: the server lets the later moment win, so the person's last word does. But
   * a yes or no never replaces a session check-in, whose results would be lost. The one on its way
   * now stays until its answer, and the newer one is sent after it.
   */
  function withoutReplaced(current: CheckInList): CheckInList {
    const kept = new Map<string, WaitingCheckIn>()
    for (const entry of current.waiting) {
      const before = kept.get(entry.eventId)
      if (before?.checkIn.kind === 'session' && entry.checkIn.kind === 'day') continue
      kept.set(entry.eventId, entry)
    }
    const waiting = current.waiting.filter(
      (entry) => entry === sending || entry === kept.get(entry.eventId),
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
   * next write, and at worst a check-in is sent, or a refusal told, once more. Before the list was
   * read there is nothing to change, and a write would replace what is there.
   */
  function change(next: (current: CheckInList) => CheckInList): Promise<void> {
    return alone(async () => {
      if (stopped || !list.loaded) return
      const changed = next(list)
      if (changed === list) return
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
        : Math.min(
            Math.max(failure.retryAfterSec * MS_PER_SECOND, SHORTEST_ASKED_MS),
            LONGEST_ASKED_MS,
          )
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

  /** One request, with this account's token or not at all. */
  async function request({ eventId, checkIn }: WaitingCheckIn): ReturnType<typeof send> {
    askedAgain = false
    if (!isCurrent()) return failed('unauthorized')
    const answer = await send(eventId, checkIn)
    return isCurrent() ? answer : failed('unauthorized')
  }

  async function sendRound(): Promise<FlushResult> {
    const tried = new Set<WaitingCheckIn>()
    let triedAgain = false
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
      const answer = await request(entry).catch(() => failed('offline'))
      if (stopped) return end('closed')

      const { eventId, checkIn } = entry
      /** The list once the entry is done. The same one when it was cleared in the meantime. */
      const settleDone = (
        refusedNow: (current: CheckInList) => CheckInList['refused'],
      ): Promise<void> =>
        settle((current) =>
          current.waiting.includes(entry)
            ? {
                ...current,
                waiting: current.waiting.filter((other) => other !== entry),
                refused: refusedNow(current),
              }
            : current,
        )
      if (answer.ok) {
        roundPause = undefined
        const { outcome, checkIn: held } = answer.data
        sent.push({ eventId, ...answer.data })
        await answers.tell({ eventId, request: checkIn, held: answer.data })
        if (outcome === 'kept_newer') {
          const lost = checkIn.kind === 'session' && !saysTheSame(held, checkIn)
          await settleDone(({ refused: before }) =>
            lost ? [...before, { eventId, checkIn, code: outcome }] : before,
          )
          continue
        }
        // A save makes the event's old refusals moot, but a yes or no holds no session's results.
        const isMoot = (refusal: RefusedCheckIn): boolean =>
          refusal.eventId === eventId &&
          (checkIn.kind === 'session' || refusal.checkIn.kind === 'day')
        await settleDone((current) => current.refused.filter((refusal) => !isMoot(refusal)))
        continue
      }

      const { error } = answer
      if (error.kind === 'refused' && FINAL_STATUSES.includes(error.status)) {
        roundPause = undefined
        const refusal = { eventId, checkIn, ...(error.code !== undefined && { code: error.code }) }
        refused.push(refusal)
        await answers.tell({ eventId, request: checkIn, held: null })
        await settleDone((current) => [...current.refused, refusal])
        continue
      }

      const kept = error.kind === 'unreadable' ? withUnreadableAnswer(entry, clock()) : entry
      await settle((current) => {
        if (kept === entry || !current.waiting.includes(entry)) return withoutReplaced(current)
        const waiting = current.waiting.map((other) => (other === entry ? kept : other))
        return withoutReplaced({ ...current, waiting })
      })
      if (error.kind === 'unauthorized') return end(error.kind)
      if (error.kind === 'offline' && askedAgain && !triedAgain) {
        triedAgain = true
        tried.delete(entry)
        continue
      }
      if (error.kind === 'offline' || error.kind === 'rate_limited') {
        roundPause = pauseAfter(roundPause, error)
        return end(error.kind)
      }
      roundPause = undefined
      tried.add(kept)
      pauses.set(kept, pauseAfter(pauses.get(entry), error))
    }
  }

  // Read early, so the count is there; a failure shows at the next call that needs the list.
  alone(load).catch(() => undefined)

  return {
    async enqueue(eventId, tapped) {
      if (stopped) throw new Error('The check-in queue is stopped')
      const tappedAt = clock()
      return alone(async () => {
        await load()
        const sessionWaits = list.waiting.some(
          (entry) => entry.eventId === eventId && entry.checkIn.kind === 'session',
        )
        if (tapped.kind === 'day' && sessionWaits) {
          return { ok: false, code: 'session_check_in_exists' }
        }
        const checkedInAt = momentFor(tappedAt, eventId, list.waiting)
        // Held to what a later start can read back.
        const checkIn = requestSchema.parse({ ...tapped, checkedInAt })
        const next = withoutReplaced({
          ...list,
          waiting: [...list.waiting, { eventId, checkIn }],
        })
        await write(next)
        show(next)
        return { ok: true }
      })
    },

    flush({ retryNow: atOnce = false } = {}) {
      retryNow = atOnce || (round !== undefined && retryNow)
      askedAgain ||= atOnce
      if (round === undefined) {
        const begun = sendRound().finally(() => {
          // Still set only after an error nothing here expects.
          if (round !== begun) return
          round = undefined
          sending = undefined
        })
        round = begun
        void rounds.tell(begun)
      }
      return round
    },

    list: () => list,

    subscribe: changes.add,

    onAnswer: answers.add,

    onRound: rounds.add,

    dismiss: (refusal) =>
      change((current) => ({
        ...current,
        refused: current.refused.filter((other) => other !== refusal),
      })),

    dismissUnreadable: () => change((current) => ({ ...current, unreadable: [] })),

    async clear() {
      if (stopped) throw new Error('The check-in queue is stopped')
      await alone(async () => {
        await store.removeItem(key)
        show({ loaded: true, waiting: [], refused: [], unreadable: [] })
      })
    },

    async take({ waiting, refused, unreadable }) {
      if (stopped) throw new Error('The check-in queue is stopped')
      await alone(async () => {
        await load()
        const next = withoutReplaced({
          loaded: true,
          waiting: [...waiting, ...list.waiting],
          refused: [...refused, ...list.refused],
          unreadable: [...unreadable, ...list.unreadable],
        })
        await write(next)
        show(next)
      })
    },

    async stop() {
      stopped = true
      await alone(() => Promise.resolve())
    },
  }
}
