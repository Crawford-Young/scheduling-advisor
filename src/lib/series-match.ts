// Which stored session of a series belongs to which planned time (cybond-specs#58,
// docs/agents/series-and-habits.md, "Pairing"). Pure, and the one answer every
// part of a rebuild uses: what is made, what is deleted or keeps its id, whose
// sharing a planned session takes and which number a kept one has afterwards.

/** One planned time of one local day. No two of a day start together. */
export interface PlannedTime {
  readonly startAtMs: number
  readonly slot: number
  readonly day: string
  /** Already begun when the save runs: it can hold a session, and gets no new one. */
  readonly past: boolean
}

/** One stored timed session of the series, with the local day it stands on. */
export interface StoredSession {
  readonly id: string
  readonly startAtMs: number
  /** Its time's number; for a session of a merged series, the number of the nearest time. */
  readonly slot: number
  readonly day: string
  /** Whether the rebuild removes it unless it is kept in place. */
  readonly deletable: boolean
  /**
   * Whether one that is not deletable still stands for its time once that time
   * moves. False holds its own start alone.
   */
  readonly holdsTime: boolean
}

export interface SessionPairing {
  /** The session each planned time is paired with, by the time's start. */
  readonly byStart: ReadonlyMap<number, StoredSession>
  /** The sessions no time is paired with. */
  readonly unpaired: readonly StoredSession[]
  /** Whether, on some day, more than one time could be the one given up to a deletable session. */
  readonly unclear: boolean
}

interface DayPairs {
  readonly pairs: ReadonlyMap<PlannedTime, StoredSession>
  readonly unclear: boolean
}

/** The session standing at `startAtMs`: of the same slot first, then one that stays. */
export function sessionAtStart<
  S extends Pick<StoredSession, 'startAtMs' | 'slot'> & { readonly deletable?: boolean },
>(
  sessions: readonly S[],
  { startAtMs, slot }: Pick<PlannedTime, 'startAtMs' | 'slot'>,
): S | undefined {
  const there = sessions.filter((session) => session.startAtMs === startAtMs)
  const own = there.filter((session) => session.slot === slot)
  const among = own.length > 0 ? own : there
  return among.find(({ deletable }) => deletable === false) ?? among[0]
}

function groupByDay<T extends { readonly day: string }>(items: readonly T[]): Map<string, T[]> {
  const days = new Map<string, T[]>()
  for (const item of items) days.set(item.day, [...(days.get(item.day) ?? []), item])
  return days
}

/** One day's times and sessions, each paired once at most: the pairs, and whether they are clear. */
function pairDay(
  times: readonly PlannedTime[],
  sessions: readonly StoredSession[],
  severalTimes: boolean,
): DayPairs {
  const pairs = new Map<PlannedTime, StoredSession>()
  const free = new Set(sessions)
  const pair = (time: PlannedTime, session: StoredSession | undefined): void => {
    if (session === undefined) return
    pairs.set(time, session)
    free.delete(session)
  }

  for (const time of times) pair(time, sessionAtStart([...free], time))

  // A time that moved: its session has its number still.
  const held: PlannedTime[] = []
  for (const time of times) {
    if (pairs.has(time)) continue
    const own = [...free].filter(({ slot }) => slot === time.slot)
    const removable = own.find(({ deletable }) => deletable)
    const staying = own.find(({ deletable, holdsTime }) => !deletable && holdsTime)
    // With one time a day, or for a time already begun, the one that stays is the day's session.
    const stayingFirst = !severalTimes || time.past
    const session = stayingFirst ? (staying ?? removable) : (removable ?? staying)
    pair(time, session)
    if (session !== undefined && session === staying && !stayingFirst) held.push(time)
  }

  // A session that stays gives its moved time up to one that would go without any.
  const leftover = [...free].find(({ deletable }) => deletable)
  const [time, ...others] = held
  if (time === undefined || leftover === undefined) return { pairs, unclear: false }
  pairs.set(time, leftover)
  return { pairs, unclear: others.length > 0 }
}

/**
 * Pairs each local day's sessions with its planned times, one to one: first by
 * the same start (the same slot before another), then by the same slot, a time
 * that moved. On a series with several times a day a session that cannot be
 * deleted takes no moved time while a deletable one that day has none: that one
 * is paired instead. A time that is removed is nobody's: its session, Fixed or
 * already begun too, takes no other.
 */
export function pairSessions(
  times: readonly PlannedTime[],
  sessions: readonly StoredSession[],
  severalTimes: boolean,
): SessionPairing {
  const byStart = new Map<number, StoredSession>()
  const paired = new Set<StoredSession>()
  const sessionsOf = groupByDay(sessions)
  let unclear = false
  for (const [day, dayTimes] of groupByDay(times)) {
    const result = pairDay(dayTimes, sessionsOf.get(day) ?? [], severalTimes)
    unclear ||= result.unclear
    for (const [time, session] of result.pairs) {
      byStart.set(time.startAtMs, session)
      paired.add(session)
    }
  }
  return { byStart, unpaired: sessions.filter((session) => !paired.has(session)), unclear }
}
