import type { Visibility } from '@/lib/schemas/visibility'

// The labels both sharing-default surfaces show (Settings' Calendar section
// and the Me tab's "What friends see", cybond-specs#17), so they never drift.

export interface VisibilityOption {
  readonly value: Visibility
  readonly label: string
}

export const VISIBILITY_OPTIONS: readonly VisibilityOption[] = [
  { value: 'public', label: 'Public' },
  { value: 'friends', label: 'Friends' },
  { value: 'busy', label: 'Busy (time only)' },
  { value: 'private', label: 'Private' },
]

export type DetailSharingValue = 'hidden' | 'shared'

export interface DetailSharingOption {
  readonly value: DetailSharingValue
  readonly label: string
}

/** `calendarPrefs.shareDetailsByDefault` as a two-option select. */
export const DETAIL_SHARING_OPTIONS: readonly DetailSharingOption[] = [
  { value: 'hidden', label: 'Hidden' },
  { value: 'shared', label: 'Shared' },
]

export function detailSharingValue(shareDetailsByDefault: boolean): DetailSharingValue {
  return shareDetailsByDefault ? 'shared' : 'hidden'
}

export function isSharedDetailValue(value: string): boolean {
  return value === 'shared'
}
