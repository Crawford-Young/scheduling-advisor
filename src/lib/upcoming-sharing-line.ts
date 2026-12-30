import { detailBlockNames } from '@/lib/detail-blocks-draft'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import type { OpenedParts } from '@/lib/sharing-strictness'

// What a series change that shares more asks about the upcoming sessions, in
// the series form and in "This event / All in series". Pure and client-safe.

/** What new sessions do, whatever the answer. */
export const NEW_SESSIONS_LINE = 'Sessions added later follow the series.'

/** Who sees the sessions at a level that shows any part of them. */
const AUDIENCE: Readonly<Record<Exclude<Visibility, 'private'>, string>> = {
  public: 'to anyone who can open your profile',
  friends: 'to friends',
  busy: 'as busy time',
}

const AND = new Intl.ListFormat('en-GB', { type: 'conjunction' })

export interface UpcomingSharingAsk {
  /** The series' level once saved. */
  readonly level: Visibility
  /** Whether the save opens that level, and not the shares alone. */
  readonly opensLevel: boolean
  /** The parts it shares, in words (`openedPartNames`). */
  readonly names: readonly string[]
  /** How many sessions it is about, or null while that is not known. */
  readonly count: number | null
}

function sessionsIn(count: number | null): string {
  if (count === null) return 'upcoming sessions'
  return count === 1 ? '1 upcoming session' : `${count} upcoming sessions`
}

/** The question beside "Keep them as they are" and "Share them too". */
export function upcomingSharingQuestion({
  level,
  opensLevel,
  names,
  count,
}: UpcomingSharingAsk): string {
  const sessions = sessionsIn(count)
  const parts = `the ${AND.format(names)}`
  const showsDetails = level === 'public' || level === 'friends'
  if (level === 'private' || (!opensLevel && !showsDetails)) {
    return `Also turn on Shared for ${parts} of ${sessions}?`
  }
  if (!opensLevel) return `Also show ${parts} of ${sessions} ${AUDIENCE[level]}?`
  const beside = showsDetails ? `with ${parts}` : `with Shared on for ${parts}`
  return `Also show ${sessions} ${AUDIENCE[level]}${names.length > 0 ? `, ${beside}` : ''}?`
}

/** The parts `opened` names, a block by its name in the details editor. */
export function openedPartNames(
  { locationVisible, descriptionVisible, sharedBlockIds = [] }: OpenedParts,
  blocks: readonly DetailBlock[],
): readonly string[] {
  const names = detailBlockNames(blocks)
  return [
    ...(locationVisible === true ? ['location'] : []),
    ...(descriptionVisible === true ? ['description'] : []),
    ...names.filter((_, index) => sharedBlockIds.includes(blocks[index]!.id)),
  ]
}
