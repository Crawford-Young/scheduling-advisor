import { z } from 'zod'

// My gear: what a person owns, filed under the activity (series) it serves.
// Client-safe: this module must never import `@/db` (the schema imports its
// constants). Model and rules: docs/agents/gear.md.

/**
 * The old fixed groups: still the `activity_group` CHECK until the contract
 * migration drops the column, and the suggestion sets an activity's title can
 * match. New rows always store `other`; where an item is shown is its series.
 */
export const GEAR_GROUPS = ['workout', 'stretch', 'read', 'code', 'other'] as const

export type GearGroup = (typeof GEAR_GROUPS)[number]

export const GEAR_GROUP_LABELS: Readonly<Record<GearGroup, string>> = {
  workout: 'Workout',
  stretch: 'Stretch',
  read: 'Read',
  code: 'Code',
  other: 'Other',
}

/** Longest item name, in characters, after cleaning. Also a CHECK on `user_gear`. */
export const MAX_GEAR_NAME_LENGTH = 40
/** Most items one person can list. */
export const MAX_GEAR_ITEMS = 50
// A raw value this long is refused before any cleaning runs on it.
const MAX_RAW_GEAR_NAME_LENGTH = 200

export const GEAR_NAME_EMPTY_ERROR = 'Enter a name'
export const GEAR_NAME_TOO_LONG_ERROR = `Keep it to ${MAX_GEAR_NAME_LENGTH} characters or fewer`
export const GEAR_NAME_CHARACTERS_ERROR =
  "Use letters, numbers, spaces and - ' & + . / ( ), starting with a letter or number"
export const GEAR_CAP_ERROR = `You can list up to ${MAX_GEAR_ITEMS} items`
/** An add to a series that is not the caller's, or not marked as using gear (any of the three). */
export const GEAR_SERIES_UNAVAILABLE_ERROR = 'That activity no longer takes gear'
/** The section for items under no marked activity of their owner's. */
export const GEAR_OTHER_LABEL = GEAR_GROUP_LABELS.other

/** The refusal for a name the person already lists, naming the section it is shown in. */
export function duplicateGearError(section: string): string {
  return `Already in your gear, under ${section}`
}

/** One owned item as the owner's own views read it. */
export interface GearItem {
  readonly id: string
  readonly name: string
}

/** A saved item and the series it is filed under (null: Other). */
export interface SavedGearItem extends GearItem {
  readonly seriesId: string | null
}

/** One of the owner's series marked as using gear, with the items filed under it. */
export interface GearSection {
  readonly seriesId: string
  readonly title: string
  /** Oldest first. */
  readonly items: readonly GearItem[]
  /** The whole suggestion set for the title (`gearSuggestionsForTitle`), owned ones included. */
  readonly suggestions: readonly string[]
}

/** The owner's gear as `/me` shows it: one section per marked series, then Other. */
export interface MyGearView {
  /** Ordered by title, case-insensitively. */
  readonly sections: readonly GearSection[]
  /** Items under no series, an unmarked one or one that is not the owner's. Oldest first. */
  readonly other: readonly GearItem[]
}

/** An item still shown in the old fixed groups (the `/me` section until it reads `MyGearView`). */
export interface GroupedGearItem extends GearItem {
  readonly group: GearGroup
}

export interface NormalisedGearName {
  /** The display form: as typed, cleaned. */
  readonly name: string
  /** The matching form, stored as `name_key`. */
  readonly nameKey: string
}

// Phone keyboards type these for an apostrophe; NFKC leaves them alone.
const TYPOGRAPHIC_APOSTROPHES = /[‘’]/g
const SPACE_RUNS = / +/g
// Letters and digits (no combining marks: a name passes only when NFKC composes
// every mark into its letter), the plain space and - ' & + . / ( ). Checked
// BEFORE trimming, so a line break, tab or other control character is refused
// wherever it sits; so are angle brackets, quote marks and emoji. This also
// bounds what an item name can carry anywhere it is later read.
const ALLOWED_CHARACTERS = /^[\p{L}\p{N} \-'&+./()]*$/u
const STARTS_WITH_LETTER_OR_DIGIT = /^[\p{L}\p{N}]/u

/** Characters as Postgres `char_length` counts them (code points, not UTF-16 units). */
function characterCount(value: string): number {
  return [...value].length
}

/** The matching form of an already clean name: what `name_key` holds. */
export function gearKey(name: string): string {
  return name.toLowerCase()
}

interface GearNameError {
  readonly error: string
}
type CleanedGearName = NormalisedGearName | GearNameError

function cleanGearName(raw: string): CleanedGearName {
  const folded = raw.normalize('NFKC').replace(TYPOGRAPHIC_APOSTROPHES, "'")
  if (!ALLOWED_CHARACTERS.test(folded)) return { error: GEAR_NAME_CHARACTERS_ERROR }
  const name = folded.trim().replace(SPACE_RUNS, ' ')
  if (name === '') return { error: GEAR_NAME_EMPTY_ERROR }
  if (!STARTS_WITH_LETTER_OR_DIGIT.test(name)) return { error: GEAR_NAME_CHARACTERS_ERROR }
  const nameKey = gearKey(name)
  // Lower-casing can lengthen a name (İ becomes two characters), and the key
  // has the same CHECK as the name.
  if (
    characterCount(name) > MAX_GEAR_NAME_LENGTH ||
    characterCount(nameKey) > MAX_GEAR_NAME_LENGTH
  ) {
    return { error: GEAR_NAME_TOO_LONG_ERROR }
  }
  return { name, nameKey }
}

/**
 * The one normalisation of an item name: Unicode NFKC, typographic apostrophes
 * to plain, trimmed, runs of spaces collapsed; the key is that lower-cased.
 * Null when the result is empty, over the cap, holds a character outside the
 * allowed set or does not start with a letter or digit.
 */
export function normaliseGearName(raw: string): NormalisedGearName | null {
  const cleaned = cleanGearName(raw)
  return 'error' in cleaned ? null : cleaned
}

const gearNameSchema = z
  .string()
  .max(MAX_RAW_GEAR_NAME_LENGTH, GEAR_NAME_TOO_LONG_ERROR)
  .transform((raw, context) => {
    const cleaned = cleanGearName(raw)
    if ('error' in cleaned) {
      context.addIssue({ code: 'custom', message: cleaned.error })
      return z.NEVER
    }
    return cleaned
  })

/**
 * `{ name, seriesId? }` in; the cleaned name, its key and the series out (null,
 * or left out, files it under Other). No other key.
 */
export const addGearSchema = z
  .strictObject({ name: gearNameSchema, seriesId: z.uuid().nullable().optional() })
  .transform(({ name, seriesId }) => ({
    name: name.name,
    nameKey: name.nameKey,
    seriesId: seriesId ?? null,
  }))

export const removeGearSchema = z.strictObject({ id: z.guid() })

/** One-tap starter items per group, each already in its clean display form. */
export const GEAR_SUGGESTIONS: Readonly<Record<GearGroup, readonly string[]>> = {
  workout: [
    'Dumbbells',
    'Kettlebell',
    'Resistance bands',
    'Pull-up bar',
    'Bench',
    'Treadmill',
    'Bike',
  ],
  stretch: ['Yoga mat', 'Foam roller'],
  read: ['E-reader'],
  code: ['Desk', 'Laptop', 'Second monitor'],
  other: [],
}

/** A group's suggestions the person does not own yet, in any group. */
export function suggestionsFor(
  group: GearGroup,
  ownedKeys: ReadonlySet<string>,
): readonly string[] {
  return GEAR_SUGGESTIONS[group].filter((name) => !ownedKeys.has(gearKey(name)))
}

/**
 * The suggestion set of the old group an activity is titled as (case and outer
 * whitespace ignored), else none. Owned items are not removed here: the view
 * hides them, so one comes back when it is removed.
 */
export function gearSuggestionsForTitle(title: string): readonly string[] {
  const key = title.trim().toLowerCase()
  const group = GEAR_GROUPS.find((known) => GEAR_GROUP_LABELS[known].toLowerCase() === key)
  return group === undefined ? [] : GEAR_SUGGESTIONS[group]
}

export interface GearGroupView {
  readonly group: GearGroup
  readonly label: string
  readonly items: readonly GroupedGearItem[]
  readonly suggestions: readonly string[]
}

/** Every group in display order with its owned items (in the order given) and open suggestions. */
export function groupGear(items: readonly GroupedGearItem[]): readonly GearGroupView[] {
  const ownedKeys = new Set(items.map((item) => gearKey(item.name)))
  return GEAR_GROUPS.map((group) => ({
    group,
    label: GEAR_GROUP_LABELS[group],
    items: items.filter((item) => item.group === group),
    suggestions: suggestionsFor(group, ownedKeys),
  }))
}
