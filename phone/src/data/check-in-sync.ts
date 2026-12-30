/**
 * Decides when the queue of check-ins is flushed, and puts each answer into the loaded data, also
 * in a round that something else began, such as a sign-out. What is laid over the loaded data is
 * what waits in the queue and nothing else, so no reload hides a check-in.
 */
import { focusManager, onlineManager, type QueryClient } from '@tanstack/react-query'

import type { ErrorCode, SaveCheckInRequest, SaveCheckInResponse } from '@/api/contract'
import type { CheckInQueue, WaitingCheckIn } from '@/features/check-in-queue/check-in-queue'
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

/** For a round that broke: what waits is still there for the next one. */
const leaveIt = (): void => undefined

/** What a screen is told of a check-in the server answered, or that still waits (null). */
function savedAs(held: SaveCheckInResponse | null): SaveResult {
  if (held === null) return { ok: true, delivery: 'waiting' }
  return held.outcome === 'kept_newer'
    ? { ok: true, delivery: 'sent', keptNewer: held.checkIn }
    : { ok: true, delivery: 'sent' }
}

export function createCheckInSync(queue: CheckInQueue, client: QueryClient): CheckInSync {
  const seen = new WeakSet<WaitingCheckIn>()
  let isOn = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let waiting: readonly WaitingCheckIn[] | undefined
  let laid: readonly EventCheckIn[] = []

  function flushNow(): void {
    queue.flush({ retryNow: true }).catch(leaveIt)
  }

  function flushIn(ms: number): void {
    clearTimeout(timer)
    timer = setTimeout(() => {
      // Back in the app, it is flushed anyway.
      if (focusManager.isFocused()) queue.flush().catch(leaveIt)
    }, ms)
  }

  function flushNew(): void {
    const news = queue.list().waiting.filter((entry) => !seen.has(entry))
    news.forEach((entry) => seen.add(entry))
    // Such as those of an earlier sign-in, once they are taken over.
    if (news.length > 0) flushIn(0)
  }

  const waits = (request: SaveCheckInRequest | undefined): boolean =>
    queue.list().waiting.some(({ checkIn }) => checkIn === request)

  /** Sends, and waits until the request has its answer, the round ended or it takes too long. */
  function sendAndWait(request: SaveCheckInRequest | undefined): Promise<void> {
    return new Promise((resolve) => {
      function done(): void {
        clearTimeout(late)
        stop()
        resolve()
      }
      const late = setTimeout(done, ANSWER_WITHIN_MS)
      const stop = queue.subscribe(() => {
        if (!waits(request)) done()
      })
      queue.flush({ retryNow: true }).then(done, done)
    })
  }

  return {
    queue,
    start() {
      isOn = true
      const stops = [
        queue.subscribe(flushNew),
        // Before the queue lets go of the check-in, so it never shows as unanswered in between.
        // That also begins the write of the week kept on the phone before the write of the queue's
        // list, and the storage does one after the other: closing the app doesn't lose the answer.
        queue.onAnswer(({ eventId, held }) =>
          showAnswered(client, 'live', held === null ? [] : [{ eventId, checkIn: held.checkIn }]),
        ),
        queue.onRound((round) => {
          clearTimeout(timer)
          round.then(({ retryAt }) => {
            if (isOn && retryAt !== null) flushIn(retryAt - Date.now())
          }, leaveIt)
        }),
        focusManager.subscribe((isFocused) => {
          if (isFocused) flushNow()
        }),
        onlineManager.subscribe((isOnline) => {
          if (isOnline) flushNow()
        }),
      ]
      flushNew()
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
      let held: SaveCheckInResponse | null = null
      const stop = queue.onAnswer((answer) => {
        if (answer.request === own) held = answer.held
      })
      await sendAndWait(own)
      stop()

      if (queue.list().refused.some(({ checkIn }) => checkIn === own)) {
        return { ok: false, why: 'refused', code: undefined, isShown: true }
      }
      return savedAs(held)
    },
    laid() {
      const { waiting: now } = queue.list()
      if (now !== waiting) {
        waiting = now
        // An event's last one counts.
        const byEvent = new Map(now.map((entry) => [entry.eventId, entry.checkIn]))
        laid = [...byEvent].map(([eventId, one]) => ({ eventId, checkIn: checkInFrom(one) }))
      }
      return laid
    },
    subscribe: queue.subscribe,
  }
}
