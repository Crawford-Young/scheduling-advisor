/** For tests only: a clock set by hand, a server with the real one's rule, a phone that can die. */
import type { SaveCheckInRequest } from '@/api/contract'
import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import type { CheckIn } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

const MS_PER_SECOND = 1000
const MAX_AHEAD_MS = 300_000

export interface Clock {
  readonly now: () => Date
  readonly advance: (seconds: number) => void
}

export function createClock(start = '2027-01-05T18:00:00.000Z'): Clock {
  let at = Date.parse(start)
  return { now: () => new Date(at), advance: (seconds) => void (at += seconds * MS_PER_SECOND) }
}

export interface Gate {
  readonly open: () => void
  readonly opened: Promise<void>
}

export function createGate(): Gate {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

/** Lets everything that waits for nothing outside run. */
export const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export interface Call {
  readonly eventId: string
  readonly checkIn: SaveCheckInRequest
}

export interface FakeServer {
  readonly send: CybondSource['saveCheckIn']
  /** Every request that arrived, in order. */
  readonly calls: Call[]
  /** The check-in each event holds. */
  readonly stored: Map<string, CheckIn>
  /** How many requests wrote. */
  writes: number
  /** Answers instead of the rule, when it gives a failure. */
  fail: (call: Call) => ApiFailure | undefined
  /** When set, an answer waits for it: the request was handled, and is still on its way back. */
  answerAfter: Promise<void> | undefined
}

function checkInFrom(request: SaveCheckInRequest, checkedInAt: string): CheckIn {
  if (request.kind === 'day') {
    return { kind: 'day', answer: request.answer, note: request.note ?? null, checkedInAt }
  }
  const { routeId, results } = request
  const answer = results.some((result) => result.status !== 'skipped') ? 'did' : 'didnt'
  return { kind: 'session', answer, routeId, results, checkedInAt }
}

const says = (checkIn: CheckIn): string => JSON.stringify({ ...checkIn, checkedInAt: '' })

/**
 * The rule of src/server/core/app-check-in.ts (`saveAppCheckInFor`, `decidedBy`): a tap over
 * 5 minutes ahead is refused, a smaller lead counts as now, a stored check-in at or after the tap
 * stays, and a yes or no never replaces an older session check-in.
 */
export function createFakeServer(now: () => Date): FakeServer {
  const refuse = (status: number, code: ApiFailure['code'] & string): ApiResult<never> => ({
    ok: false,
    error: { kind: 'refused', status, code },
  })

  function save({ eventId, checkIn: request }: Call): Awaited<ReturnType<FakeServer['send']>> {
    const failure = server.fail({ eventId, checkIn: request })
    if (failure) return { ok: false, error: failure }
    const tapped = Date.parse(request.checkedInAt)
    if (tapped - now().getTime() > MAX_AHEAD_MS) return refuse(400, 'clock_ahead')
    const at = Math.min(tapped, now().getTime())
    const checkIn = checkInFrom(request, new Date(at).toISOString())
    const stored = server.stored.get(eventId)
    if (stored && Date.parse(stored.checkedInAt) >= at) {
      const outcome = says(stored) === says(checkIn) ? 'unchanged' : 'kept_newer'
      return { ok: true, data: { outcome, checkIn: stored } }
    }
    if (stored?.kind === 'session' && checkIn.kind === 'day') {
      return refuse(409, 'session_check_in_exists')
    }
    server.stored.set(eventId, checkIn)
    server.writes += 1
    return { ok: true, data: { outcome: 'saved', checkIn } }
  }

  const server: FakeServer = {
    calls: [],
    stored: new Map(),
    writes: 0,
    fail: () => undefined,
    answerAfter: undefined,
    async send(eventId, checkIn) {
      server.calls.push({ eventId, checkIn })
      const answer = save({ eventId, checkIn })
      await server.answerAfter
      return answer
    },
  }
  return server
}

/** What stays on the phone, over any number of app runs. */
export interface Disk {
  readonly entries: Map<string, string>
  readonly store: KeyValueStore
  /** Every write fails while true. */
  full: boolean
  /** Every read fails while true. */
  locked: boolean
  /** When set, a write waits for it before it lands. */
  writeAfter: Promise<void> | undefined
}

export function createDisk(): Disk {
  const entries = new Map<string, string>()
  async function write(change: () => void): Promise<void> {
    await disk.writeAfter
    if (disk.full) throw new Error('disk full')
    change()
  }
  const disk: Disk = {
    entries,
    full: false,
    locked: false,
    writeAfter: undefined,
    store: {
      getItem: (key) =>
        disk.locked
          ? Promise.reject(new Error('locked'))
          : Promise.resolve(entries.get(key) ?? null),
      setItem: (key, value) => write(() => void entries.set(key, value)),
      removeItem: (key) => write(() => void entries.delete(key)),
    },
  }
  return disk
}
