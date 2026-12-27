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
  /** Fixed and still to come: the one reason to stay that can refuse a save. */
  readonly fixed: boolean
  /** Whether it stands on this day only as the session a person moved off it. */
  readonly cameFrom?: boolean
}

export interface SessionPairing {
  /** The session each planned time is paired with, by the time's start. */
  readonly byStart: ReadonlyMap<number, StoredSession>
  /** The sessions no time is paired with. */
  readonly unpaired: readonly StoredSession[]
  /** The earliest Fixed session that keeps a moved time another session would go without. */
  readonly blocking: StoredSession | undefined
}

interface DayPairs {
  readonly pairs: ReadonlyMap<PlannedTime, StoredSession>
  readonly blocking: StoredSession | undefined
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

/**
 * The free session `time` can have when its own is another time's: one of that
 * time's number, or, where that is taken as well, of the number of the time that
 * has it, and so on. One the rebuild removes comes first.
 */
function sessionLeftFor(
  time: PlannedTime,
  pairs: ReadonlyMap<PlannedTime, StoredSession>,
  free: ReadonlySet<StoredSession>,
): StoredSession | undefined {
  const seen = new Set<number>()
  let slot: number | undefined = time.slot
  while (slot !== undefined && !seen.has(slot)) {
    seen.add(slot)
    const own = [...free].filter((session) => session.slot === slot)
    const session = own.find(({ deletable }) => deletable) ?? own.find(({ holdsTime }) => holdsTime)
    if (session !== undefined) return session
    slot = [...pairs].find(([, taken]) => taken.slot === slot)?.[0].slot
  }
  return undefined
}

/** One day's times and sessions, each paired once at most: the pairs, and a Fixed one in the way. */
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

  // One moved off this day has the time of its number, before any that moved onto the day.
  const cameFrom = sessions.filter((session) => session.cameFrom === true)
  for (const time of times) {
    pair(
      time,
      cameFrom.find((session) => free.has(session) && session.slot === time.slot),
    )
  }
  const doneSlots = new Set([...pairs.keys()].map(({ slot }) => slot))

  // With one time a day, a session that stays for the whole day is the day's, wherever it stands.
  // Every day here has a time: days are grouped from the times.
  const only = times[0]!
  const holders = severalTimes
    ? []
    : sessions.filter(({ deletable, holdsTime }) => !deletable && holdsTime)
  if (!pairs.has(only)) pair(only, sessionAtStart(holders, only) ?? holders[0])

  for (const time of times) {
    if (!pairs.has(time)) pair(time, sessionAtStart([...free], time))
  }

  // A time that moved: its session has its number still.
  const held: PlannedTime[] = []
  for (const time of times) {
    if (pairs.has(time)) continue
    const own = [...free].filter(({ slot }) => slot === time.slot)
    const removable = own.find(({ deletable }) => deletable)
    const staying = own.find(({ deletable, holdsTime }) => !deletable && holdsTime)
    // For a time already begun, the one that stays is its session.
    const session = time.past ? (staying ?? removable) : (removable ?? staying)
    pair(time, session)
    if (session !== undefined && session === staying && !time.past) held.push(time)
  }

  // A time whose session another took at its start: the one that other left behind, and so on.
  for (const time of times) {
    if (pairs.has(time) || time.past) continue
    const session = sessionLeftFor(time, pairs, free)
    pair(time, session)
    if (session?.deletable === false) held.push(time)
  }

  // Sessions that stay give their moved times up to those that would go without
  // any: the ones that are not Fixed, one each. More than that and a Fixed one is in the way.
  // One whose time the session moved off this day has is left over for good: it asks for none.
  const leftover = [...free].filter(({ deletable, slot }) => deletable && !doneSlots.has(slot))
  const giving = held.filter((time) => !pairs.get(time)!.fixed)
  const [blocking] =
    leftover.length > giving.length
      ? held
          .map((time) => pairs.get(time)!)
          .filter(({ fixed }) => fixed)
          .sort((a, b) => a.startAtMs - b.startAtMs)
      : []
  giving.slice(0, leftover.length).forEach((time, index) => pairs.set(time, leftover[index]!))
  return { pairs, blocking }
}

/**
 * Pairs each local day's sessions with its planned times, one to one: first a
 * session moved off the day with the time of its number, then by
 * the same start (the same slot before another), then by the same slot, a time
 * that moved. A time whose session another one took at its start has the session
 * that other left behind, so a day keeps as many. On a series with several times
 * a day sessions that cannot be deleted take no moved time while a deletable
 * one that day has none: those are paired instead. With one time a day a
 * session that stays for the whole day is that day's, before one at the time's
 * start. A time that is removed is nobody's: its session, Fixed or already begun
 * too, takes no other.
 */
export function pairSessions(
  times: readonly PlannedTime[],
  sessions: readonly StoredSession[],
  severalTimes: boolean,
): SessionPairing {
  const byStart = new Map<number, StoredSession>()
  const paired = new Set<StoredSession>()
  const sessionsOf = groupByDay(sessions)
  const inTheWay: StoredSession[] = []
  for (const [day, dayTimes] of groupByDay(times)) {
    const result = pairDay(dayTimes, sessionsOf.get(day) ?? [], severalTimes)
    if (result.blocking !== undefined) inTheWay.push(result.blocking)
    for (const [time, session] of result.pairs) {
      byStart.set(time.startAtMs, session)
      paired.add(session)
    }
  }
  const [blocking] = inTheWay.sort((a, b) => a.startAtMs - b.startAtMs)
  return { byStart, unpaired: sessions.filter((session) => !paired.has(session)), blocking }
}
