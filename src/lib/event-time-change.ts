// Whether an update changes an event's time. Pure: the write
// (src/server/core/events.ts) and Cy's action card
// (src/lib/chat/action-card-view.ts) must answer this the same way.

export interface StoredTimes {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** What is compared against: a stored row's dates, or the instants of an answer. */
interface ComparedTimes {
  readonly startAt: Date | string | null
  readonly endAt: Date | string | null
  readonly allDay: boolean
}

interface SentTimes {
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
}

/** Milliseconds, so two spellings of one instant compare equal. */
export function instantMs(value: Date | string | null): number | null {
  return value === null ? null : new Date(value).getTime()
}

/** True when a sent startAt, endAt or allDay differs in value from the stored one. */
export function changesTime(fields: SentTimes, current: ComparedTimes): boolean {
  return (
    (fields.startAt !== undefined && instantMs(fields.startAt) !== instantMs(current.startAt)) ||
    (fields.endAt !== undefined && instantMs(fields.endAt) !== instantMs(current.endAt)) ||
    (fields.allDay !== undefined && fields.allDay !== current.allDay)
  )
}
