// The grid's inline create (`WeekCalendarView` onEventCreate) mapped onto the
// instants the app stores. Browser-side: the payload's times are local
// wall-clock strings, read in the browser's zone.

const MS_PER_MINUTE = 60_000

interface InlineCreateSlot {
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
}

interface StoredTimes {
  readonly startAt: string
  readonly endAt: string
}

/**
 * The stored `startAt` / `endAt` of an inline create. A timed slot keeps its
 * own times. An all-day one arrives (ui >=0.50.0) as local 00:00 of its first
 * day to the local midnight after its last day, exclusive; the app stores an
 * all-day event as 00:00 to 23:59 of its last day (EventFormDialog, the Google
 * import), so the end moves back one minute: 23:59, or on a day a
 * spring-forward gap ends, its last minute that exists.
 */
export function inlineCreateTimes(slot: InlineCreateSlot): StoredTimes {
  const start = new Date(slot.start)
  const end = new Date(slot.end)
  if (slot.allDay === true) end.setTime(end.getTime() - MS_PER_MINUTE)
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}
