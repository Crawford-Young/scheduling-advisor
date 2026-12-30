import type { UpcomingSharingRequest } from '@/components/forms/upcoming-sharing'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { openedParts, type OpenedParts, type SharedParts } from '@/lib/sharing-strictness'
import { openedPartNames } from '@/lib/upcoming-sharing-line'

/** What "All in series" would open, asked in "This event / All in series". */
export interface ScopeSharing extends UpcomingSharingRequest {
  /** The edited event is one of the sessions it would open. */
  readonly includesThis: boolean
}

interface SharingFields extends Partial<Omit<SharedParts, 'details'>> {
  readonly details?: readonly DetailBlock[]
  readonly detailsSharedChanged?: readonly string[]
}

export interface ScopeSharingInput {
  readonly eventId: string
  readonly seriesId: string
  /** The series' own sharing: what its other sessions are measured against, as core does. */
  readonly series: SharedParts
  /** The edited event's sharing, or null once it has started: it is then no upcoming session. */
  readonly event: SharedParts | null
  readonly fields: SharingFields
}

/** The parts either of the two opens. */
function either(one: OpenedParts | null, other: OpenedParts | null): OpenedParts | null {
  if (one === null || other === null) return one ?? other
  const ids = new Set([...(one.sharedBlockIds ?? []), ...(other.sharedBlockIds ?? [])])
  return { ...one, ...other, ...(ids.size > 0 ? { sharedBlockIds: [...ids] } : {}) }
}

/** What saving `fields` to the whole series opens; undefined for nothing. */
export function scopeSharing({
  eventId,
  seriesId,
  series,
  event,
  fields,
}: ScopeSharingInput): ScopeSharing | undefined {
  const here = event === null ? null : openedParts(event, fields)
  const opened = either(openedParts(series, fields), here)
  if (opened === null) return undefined
  return {
    opened,
    level: fields.visibility ?? series.visibility,
    names: openedPartNames(opened, fields.details ?? []),
    ask: {
      seriesId,
      eventId,
      ...opened,
      // The level the save writes, when it writes one: what the sessions end at.
      ...(fields.visibility === undefined ? {} : { visibility: fields.visibility }),
    },
    includesThis: here !== null,
  }
}
