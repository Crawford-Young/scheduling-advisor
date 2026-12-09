import type { LedgerEntry, Reservation, SpendLedger, TokenUsage } from './ledger'
import type { ModelRequest } from './request'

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
}

/** The one seam to a model. Tests use a fake; nothing else sends a request. */
export interface EvalClient {
  send(request: ModelRequest): Promise<ModelResponse>
}

/** A failed request that still knows what the provider billed for it. */
export class EvalRequestError extends Error {
  readonly usage: TokenUsage | undefined

  constructor(message: string, usage?: TokenUsage) {
    super(message)
    this.name = 'EvalRequestError'
    this.usage = usage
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
}

export interface RunOutcome {
  readonly records: readonly TaskRecord[]
  /** Requests actually sent, retries included. */
  readonly sent: number
  /** True when tasks were left unsent because the spend cap was reached. */
  readonly stoppedByCap: boolean
  /** True when the circuit breaker ended the run: tasks may be unsent, and no retry was owed. */
  readonly stoppedByFailures: boolean
  /** The consecutive-failure limit this run used. */
  readonly failureLimit: number
  /**
   * Set when a request was billed above its reservation, which ended the run:
   * the first such ledger entry. The input estimate was not an upper bound.
   */
  readonly overrun?: LedgerEntry
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs the tasks through the client, at most `concurrency` at once. Every
 * request, retries included, is reserved in the ledger first; a worker whose
 * reservation is refused sends nothing, puts its task back and stops. The run
 * ends when the queue is empty, every worker has been refused, or the circuit
 * breaker trips: after `maxConsecutiveFailures` failed requests in a row no
 * task is started and no retry is sent; requests already in flight are still
 * settled and recorded. Any success resets the count. A request billed above
 * its reservation ends the run the same way, whether it succeeded or failed.
 */
export async function runTasks(options: RunOptions): Promise<RunOutcome> {
  const { client, ledger, maxRetries, onRecord } = options
  const failureLimit = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES
  const queue = [...options.tasks]
  const records: TaskRecord[] = []
  let sent = 0
  let consecutiveFailures = 0
  let tripped = false
  let overrun: LedgerEntry | undefined

  /** Settles a request; a bill above its reservation is kept as the reason the run ends. */
  function settle(reservation: Reservation, usage: TokenUsage | undefined): void {
    const entry = ledger.settle(reservation, usage)
    if (entry.overReservation) overrun ??= entry
  }

  async function runTask(task: EvalTask): Promise<TaskRecord | null> {
    const { request } = task
    for (let attempt = 1; ; attempt += 1) {
      const reservation = ledger.reserve(
        request.model,
        task.key,
        request.estimatedInputTokens,
        request.maxOutputTokens,
      )
      if (reservation === null) return null
      sent += 1
      const base = { key: task.key, meta: task.meta, model: request.model, attempts: attempt }
      const startedAt = Date.now()
      try {
        const response = await client.send(request)
        settle(reservation, response.usage)
        consecutiveFailures = 0
        return { ...base, latencyMs: Date.now() - startedAt, response }
      } catch (error) {
        // The provider may have billed a failed request: the reservation is
        // charged in full unless the error carries usage that proves less.
        settle(reservation, error instanceof EvalRequestError ? error.usage : undefined)
        consecutiveFailures += 1
        if (consecutiveFailures >= failureLimit) tripped = true
        if (attempt > maxRetries || tripped || overrun) {
          return { ...base, latencyMs: Date.now() - startedAt, error: errorMessage(error) }
        }
      }
    }
  }

  async function worker(): Promise<void> {
    while (!tripped && !overrun) {
      const task = queue.shift()
      if (task === undefined) return
      const record = await runTask(task)
      if (record === null) {
        queue.unshift(task)
        return
      }
      records.push(record)
      await onRecord?.(record)
    }
  }

  await Promise.all(Array.from({ length: options.concurrency }, () => worker()))
  return {
    records,
    sent,
    stoppedByCap: queue.length > 0 && !tripped && !overrun,
    stoppedByFailures: tripped,
    failureLimit,
    ...(overrun ? { overrun } : {}),
  }
}
