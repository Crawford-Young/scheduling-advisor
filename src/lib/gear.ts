// My gear: what a person owns, grouped by the activity it serves. Client-safe:
// this module must never import `@/db` (the schema imports its constants).
// Model and rules: docs/agents/gear.md.

/** Where an item is shown. Matching is by name alone, so a name exists once per person. */
export const GEAR_GROUPS = ['workout', 'stretch', 'read', 'code', 'other'] as const

export type GearGroup = (typeof GEAR_GROUPS)[number]

/** Longest item name, in characters, after cleaning. Also a CHECK on `user_gear`. */
export const MAX_GEAR_NAME_LENGTH = 40
