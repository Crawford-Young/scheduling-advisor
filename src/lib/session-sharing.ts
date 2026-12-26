import type { Visibility } from '@/lib/schemas/visibility'

// The sharing a person chose for one session of a series (cybond-specs#64),
// kept by the session's original start so a new rule can still find it. Pure:
// no database and no auth.

/** What a session shares, part by part. Stored as JSON, so the blocks are a list. */
export interface SharingLevel {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly sharedBlockIds: readonly string[]
}

/** A session a choice holds that is not its own: the one written nearest to it under a new rule. */
export interface HeldDate {
  /** The held session's start, an ISO instant. */
  readonly startAt: string
  readonly timeZone: string
  /** What the session shares without any choice; null while it has no row, so its series' own. */
  readonly base: SharingLevel | null
}
