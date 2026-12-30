/**
 * Decides when the queue of check-ins is flushed, and puts the answers into the loaded data, also
 * those of a round that something else began, such as a sign-out. A check-in that waits is laid over whatever is loaded, so no reload hides it.
 */
import { focusManager, onlineManager, type QueryClient } from '@tanstack/react-query'

import type { ErrorCode, SaveCheckInRequest } from '@/api/contract'
import type {
  CheckInQueue,
  FlushOptions,
  FlushResult,
  WaitingCheckIn,
} from '@/features/check-in-queue/check-in-queue'
import type { CheckIn } from '@/pure/types'

import { checkInFrom, showAnswered, type EventCheckIn } from './check-in-changes'

/** By then it is safe on the phone, so the person needn't wait for a slow network. */
const ANSWER_WITHIN_MS = 4_000

export type SaveResult =
  | {
      readonly ok: true
      /** Whether the server has it, or the phone keeps it until it can be sent. */
      readonly delivery: 'sent' | 'waiting'
      /** The event had a check-in made after this one, and holds that. */
      readonly keptNewer?: CheckIn
    }
  | {
      readonly ok: false
      readonly why: 'refused'
      readonly code: ErrorCode | undefined
      /** The queue holds the refusal, and `RefusedCheckIns` shows it over any screen. */
      readonly isShown: boolean
    }
  /** Not even the phone has it: the person can try again. */
  | { readonly ok: false; readonly why: 'not_kept' }

/** Never rejects. */
export type SaveCheckIn = (eventId: string, request: SaveCheckInRequest) => Promise<SaveResult>

interface Laid extends EventCheckIn {
  readonly request: SaveCheckInRequest
}

export interface CheckInSync {
  readonly queue: CheckInQueue
  /** Flushes now and from here on, until the returned function is called. */
  readonly start: () => () => void
  /** The person asked for newer data. */
  readonly flush: () => void
  readonly save: SaveCheckIn
  /** What is laid over the loaded data. The same list until something changes. */
  readonly laid: () => readonly EventCheckIn[]
  readonly subscribe: (listener: () => void) => () => void
}

export function createCheckInSync(queue: CheckInQueue, client: QueryClient): CheckInSync {
  const listeners = new Set<() => void>()
  const seen = new WeakSet<WaitingCheckIn>()
  let isOn = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let laid: readonly Laid[] = []
  /** The latest round, done once its answers are in the loaded data. Null when it broke. */
  let latest: Promise<FlushResult | null> = Promise.resolve(null)
  /** Rounds whose answers are not in the loaded data yet. */
  let openRounds = 0

  function lay(): void {
    const byEvent = new Map<string, Laid>()
    // One that was just answered stays until its answer is in the loaded data.
    if (openRounds > 0) for (const one of laid) byEvent.set(one.eventId, one)
    for (const { eventId, checkIn: request } of queue.list().waiting) {
      if (byEvent.get(eventId)?.request === request) continue
      byEvent.set(eventId, { eventId, request, checkIn: checkInFrom(request) })
    }
    const next = [...byEvent.values()]
    const isSame =
      next.length === laid.length && next.every((one, at) => one.request === laid[at]?.request)
    if (isSame) return
    laid = next
    listeners.forEach((listener) => listener())
  }

  function flushIn(ms: number): void {
    clearTimeout(timer)
    timer = setTimeout(() => {
      // Back in the app, it is flushed anyway.
      if (focusManager.isFocused()) void flush()
    }, ms)
  }

  /** Each round comes by here once, from `onRound`. */
  async function handle(round: Promise<FlushResult>): Promise<FlushResult | null> {
    clearTimeout(timer)
    openRounds += 1
    const result = await round.catch(() => null)
    // Before anything else is waited for: the next round clears it.
    if (isOn && result !== null && result.retryAt !== null) flushIn(result.retryAt - Date.now())
    if (isOn && result !== null && result.sent.length + result.refused.length > 0) {
      await showAnswered(client, 'live', result.sent)
    }
    openRounds -= 1
    lay()
    return result
  }

  function flush(options?: FlushOptions): Promise<FlushResult | null> {
    // Its own failure is `handle`'s: a round that begins here is `latest` before this returns.
    queue.flush(options).catch(() => undefined)
    return latest
  }
  const flushNow = (): void => void flush({ retryNow: true })

  function changed(): void {
    const news = queue.list().waiting.filter((entry) => !seen.has(entry))
    news.forEach((entry) => seen.add(entry))
    // Such as those of an earlier sign-in, once they are taken over.
    if (news.length > 0) flushIn(0)
    lay()
  }

  return {
    queue,
    start() {
      isOn = true
      const stops = [
        queue.subscribe(changed),
        queue.onRound((round) => {
          latest = handle(round)
        }),
        focusManager.subscribe((isFocused) => {
          if (isFocused) flushNow()
        }),
        onlineManager.subscribe((isOnline) => {
          if (isOnline) flushNow()
        }),
      ]
      changed()
      flushNow()
      return () => {
        isOn = false
        clearTimeout(timer)
        stops.forEach((stop) => stop())
      }
    },
    flush: flushNow,
    async save(eventId, request) {
      try {
        const taken = await queue.enqueue(eventId, request)
        if (!taken.ok) return { ok: false, why: 'refused', code: taken.code, isShown: false }
      } catch {
        return { ok: false, why: 'not_kept' }
      }
      const own = queue.list().waiting.findLast((entry) => entry.eventId === eventId)?.checkIn

      let late: ReturnType<typeof setTimeout> | undefined
      const result = await Promise.race([
        flush({ retryNow: true }),
        new Promise<null>((resolve) => {
          late = setTimeout(() => resolve(null), ANSWER_WITHIN_MS)
        }),
      ])
      clearTimeout(late)

      const { waiting, refused } = queue.list()
      if (refused.some(({ checkIn }) => checkIn === own)) {
        return { ok: false, why: 'refused', code: undefined, isShown: true }
      }
      const sent = result?.sent.findLast((one) => one.eventId === eventId)
      if (sent === undefined || waiting.some(({ checkIn }) => checkIn === own)) {
        return { ok: true, delivery: 'waiting' }
      }
      return sent.outcome === 'kept_newer'
        ? { ok: true, delivery: 'sent', keptNewer: sent.checkIn }
        : { ok: true, delivery: 'sent' }
    },
    laid: () => laid,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
