import type { HoldDraw, LedgerEntry, Reservation, SpendLedger, TokenUsage } from './ledger'
import type { ModelRequest } from './request'

/** A ledger entry billed above its reservation: it always carries what had been reserved. */
export interface OverrunEntry extends LedgerEntry {
  readonly reservedMicroUsd: number
}

/** A tool call as the model wrote it: recorded, never executed. */
export interface RecordedToolCall {
  readonly name: string
  readonly args: unknown
}

export interface ModelResponse {
  readonly text: string
  readonly toolCalls: readonly RecordedToolCall[]
  /** The SDK's unified finish reason; `content-filter` is a refusal. */
  readonly finishReason: string
  readonly rawFinishReason: string | undefined
  readonly usage: TokenUsage | undefined
  /**
   * The model the provider's response body says served the request; absent
   * when the body names none. Never filled in from the model that was asked for.
   */
  readonly servedModel?: string
}

/** The one seam to a model. Tests use a fake; nothing else sends a request. */
export interface EvalClient {
  send(request: ModelRequest): Promise<ModelResponse>
}

/** Where a failed request failed: read off the thrown value, which is itself never kept. */
export interface RequestErrorOrigin {
  readonly status?: number
  readonly errorClass?: string
}

/** A failed request that still knows what the provider billed for it. */
export class EvalRequestError extends Error {
  readonly usage: TokenUsage | undefined
  /** The HTTP status the provider answered with; none when the failure was not an answer. */
  readonly status: number | undefined
  /** The class of the failure and of its cause, with the cause's error code: names, never a message. */
  readonly errorClass: string | undefined

  constructor(message: string, usage?: TokenUsage, origin: RequestErrorOrigin = {}) {
    super(message)
    this.name = 'EvalRequestError'
    this.usage = usage
    this.status = origin.status
    this.errorClass = origin.errorClass
  }
}

/**
 * The circuit breaker: this many failed requests in a row (retries count) end
 * the run. A wrong model id or a dead key fails every request, and each
 * failure is charged its full reservation, so without a stop the whole cap
 * would be spent on paper.
 */
export const MAX_CONSECUTIVE_FAILURES = 3

export interface EvalTask {
  /** Stable across runs, so a resumed run can skip what is already recorded. */
  readonly key: string
  readonly meta: Readonly<Record<string, string | number>>
  readonly request: ModelRequest
  /** The block (a sweep: the case) the task belongs to: none of a block is sent before all of it is held. */
  readonly block?: string
  /**
   * The hold each attempt is paid from; `releaseUnused` gives back the attempts
   * a finished task did not need, or did not send because a retry was refused.
   * With `firstAttemptOnly` the hold covers one attempt: a retry draws nothing
   * from it and must fit in free budget. No production caller sets `releaseUnused` today (the
   * one-attempt holds of the sweep and grading never have an unused attempt to give back), so it
   * stays a tested guard for a multi-attempt hold, not a live path.
   */
  readonly draw?: HoldDraw & {
    readonly releaseUnused: boolean
    readonly firstAttemptOnly?: boolean
  }
  /**
   * Builds the request when the task is reached, from what the run has
   * recorded so far; `request` is then only what a dry run prices. Null: the
   * task is not sent and leaves no record.
   */
  readonly resolveRequest?: (records: readonly TaskRecord[]) => ModelRequest | null
}

export interface TaskRecord {
  readonly key: string
  readonly meta: Readonly<Record<string, string | number>>
  readonly model: string
  /** Requests sent for this task, the first try included. */
  readonly attempts: number
  /** Wall-clock time of the last attempt. */
  readonly latencyMs: number
  readonly response?: ModelResponse
  /** Set when every attempt failed. */
  readonly error?: string
}

export interface RunOptions {
  readonly tasks: readonly EvalTask[]
  readonly client: EvalClient
  readonly ledger: SpendLedger
  readonly concurrency: number
  readonly maxRetries: number
  /** Called once per finished task, e.g. to append it to the results file; a promise is awaited. */
  readonly onRecord?: (record: TaskRecord) => unknown
  /** Failed requests in a row that end the run; defaults to `MAX_CONSECUTIVE_FAILURES`. */
  readonly maxConsecutiveFailures?: number
  /**
   * Called once per block, before its first task: false when the block's
   * budget cannot be set aside. Then no task of it, or of any block after it,
   * is sent, and the run ends as a cap stop once the blocks under way are done.
   */
  readonly startBlock?: (block: string) => boolean
}

export interface RunOutcome {
  readonly records: readonly TaskRecord[]
  /** Requests actually sent, retries included. */
  readonly sent: number
  /** True when tasks were left unsent, or a retry was not sent, because the spend cap was reached. */
  readonly stoppedByCap: boolean
  /**
   * Of the tasks left unsent at the cap, the ones whose first attempt had failed:
   * a retry that did not fit. Each such task is left for a later run, never re-sent in this one.
   */
  readonly retriesNotSent: number
  /** True when the circuit breaker ended the run: tasks may be unsent, and no retry was owed. */
  readonly stoppedByFailures: boolean
  /** The consecutive-failure limit this run used. */
  readonly failureLimit: number
  /**
   * Set when a request was billed above its reservation, which ended the run:
   * the first such ledger entry. The input estimate was not an upper bound.
   */
  readonly overrun?: OverrunEntry
  /**
   * Set when something outside a request threw (the ledger could not be
   * written, a record could not be appended): the error's message. No request
   * was started after it, and every request in flight was awaited and settled
   * before `runTasks` returned.
   */
  readonly aborted?: string
}

/** A task whose reservation was refused at `refusedAttempt`: that attempt was not sent. */
interface Refused {
  readonly refusedAttempt: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs the tasks through the client, at most `concurrency` at once. Every
 * request, retries included, is reserved in the ledger first; a refused
 * reservation sends nothing. A task refused at its first attempt goes back on
 * the queue and its worker stops; one refused at a retry is final for the run,
 * so it is never started again at attempt 1 from another task's share, and its
 * worker goes on to the next task, which may have a hold of its own. The run
 * ends when the queue is empty, every worker has been refused, or the circuit
 * breaker trips: after `maxConsecutiveFailures` failed requests in a row no
 * task is started and no retry is sent; requests already in flight are still
 * settled and recorded. Any success resets the count. A request billed above
 * its reservation ends the run the same way, whether it succeeded or failed.
 *
 * A throw from the ledger or from `onRecord` is not a failed request: it stops
 * every worker before its next request, retries included, and is reported as
 * `aborted` once the requests in flight have come back and been settled. The
 * promise never rejects while a request is in flight, so a caller that
 * releases the lock after `runTasks` cannot release it under a live request.
 */
export async function runTasks(options: RunOptions): Promise<RunOutcome> {
  const { client, ledger, maxRetries, onRecord } = options
  const failureLimit = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES
  const queue = [...options.tasks]
  const records: TaskRecord[] = []
  let sent = 0
  let consecutiveFailures = 0
  let tripped = false
  let overrun: OverrunEntry | undefined
  let failure: { readonly error: unknown } | undefined
  const started = new Set<string>()
  let blockRefused = false
  let retriesNotSent = 0

  /** Settles a request; a bill above its reservation is kept as the reason the run ends. */
  function settle(reservation: Reservation, usage: TokenUsage | undefined): void {
    const entry = ledger.settle(reservation, usage)
    const { reservedMicroUsd } = entry
    // The ledger names what had been reserved only on a bill above it.
    if (reservedMicroUsd !== undefined) overrun ??= { ...entry, reservedMicroUsd }
  }

  /** A record, or the attempt whose reservation was refused: nothing was sent for it. */
  async function runTask(task: EvalTask, request: ModelRequest): Promise<TaskRecord | Refused> {
    for (let attempt = 1; ; attempt += 1) {
      const reservation = ledger.reserve(
        request.model,
        task.key,
        request.estimatedInputTokens,
        request.maxOutputTokens,
        attempt > 1 && task.draw?.firstAttemptOnly ? undefined : task.draw,
      )
      if (reservation === null) {
        // A refused first attempt goes back for a worker that finds room; a refused
        // retry is final for this run, so no worker restarts the task at attempt 1.
        if (attempt > 1) retriesNotSent += 1
        else queue.unshift(task)
        return { refusedAttempt: attempt }
      }
      sent += 1
      const base = { key: task.key, meta: task.meta, model: request.model, attempts: attempt }
      const startedAt = Date.now()
      let response: ModelResponse
      try {
        response = await client.send(request)
      } catch (error) {
        // The provider may have billed a failed request: the reservation is
        // charged in full unless the error carries usage that proves less.
        settle(reservation, error instanceof EvalRequestError ? error.usage : undefined)
        consecutiveFailures += 1
        if (consecutiveFailures >= failureLimit) tripped = true
        if (attempt > maxRetries || tripped || overrun || failure) {
          return { ...base, latencyMs: Date.now() - startedAt, error: errorMessage(error) }
        }
        continue
      }
      // Outside the try: a ledger that cannot settle an answered request ends
      // the run. It is never read as a failed request, settled again or re-sent.
      settle(reservation, response.usage)
      consecutiveFailures = 0
      return { ...base, latencyMs: Date.now() - startedAt, response }
    }
  }

  /** Gives back the share of the attempts a finished task did not send; never a sibling's share. */
  function releaseUnused({ draw }: EvalTask, attemptsSent: number): void {
    if (!draw?.releaseUnused) return
    // A hold of one attempt has nothing to give back for a retry, which is paid from free budget.
    const held = draw.firstAttemptOnly ? 1 : maxRetries + 1
    const unused = Math.max(0, held - attemptsSent)
    ledger.releaseHold(draw.kind, draw.label, unused * draw.plannedMicroUsd)
  }

  async function worker(): Promise<void> {
    try {
      while (!tripped && !overrun && !failure) {
        const task = queue.shift()
        if (task === undefined) return
        const { block } = task
        if (block !== undefined && !started.has(block)) {
          // Blocks are queued in order, so nothing behind a refused block has started either.
          blockRefused ||= !options.startBlock!(block)
          if (blockRefused) {
            queue.unshift(task)
            return
          }
          started.add(block)
        }
        const request = task.resolveRequest ? task.resolveRequest(records) : task.request
        if (request === null) continue
        const record = await runTask(task, request)
        if ('refusedAttempt' in record) {
          // A refused first attempt is back on the queue: this worker has no room and stops.
          if (record.refusedAttempt === 1) return
          // A refused retry is final for its task: its own unused attempts go back, and the
          // next task may have a hold of its own.
          releaseUnused(task, record.refusedAttempt - 1)
          continue
        }
        releaseUnused(task, record.attempts)
        records.push(record)
        await onRecord?.(record)
      }
    } catch (error) {
      failure ??= { error }
    }
  }

  await Promise.all(Array.from({ length: options.concurrency }, () => worker()))
  return {
    records,
    sent,
    stoppedByCap: queue.length + retriesNotSent > 0 && !tripped && !overrun && !failure,
    retriesNotSent,
    stoppedByFailures: tripped,
    failureLimit,
    ...(overrun ? { overrun } : {}),
    ...(failure ? { aborted: errorMessage(failure.error) } : {}),
  }
}
