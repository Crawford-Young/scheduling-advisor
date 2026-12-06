import { USERNAME_MAX } from '@/lib/schemas/username'

// Generated default usernames (cybond-specs#15): `<first name>_<4 digits>`,
// e.g. `maya_4821`. The separator is `_` because usernameSchema allows only
// [a-z0-9_]. Every candidate is valid by construction and never exactly a
// reserved name, since each reserved name has no `_<digits>` tail.

const SEPARATOR = '_'
const SUFFIX_DIGITS = 4
const BASE_MAX = USERNAME_MAX - SEPARATOR.length - SUFFIX_DIGITS

export const DEFAULT_USERNAME_SUFFIX_MIN = 1000
export const DEFAULT_USERNAME_SUFFIX_MAX = 9999

// Used when the name has no letters or digits after folding to ASCII.
const FALLBACK_BASE = 'user'

/**
 * The first word of `name` that still has letters or digits once folded to
 * lowercase ASCII (accents dropped), cut so the suffix fits; else `user`.
 */
export function defaultUsernameBase(name: string | null): string {
  const words = (name ?? '').normalize('NFKD').toLowerCase().split(/\s+/)
  for (const word of words) {
    const slug = word.replace(/[^a-z0-9]/g, '').slice(0, BASE_MAX)
    if (slug !== '') return slug
  }
  return FALLBACK_BASE
}

export function defaultUsernameCandidate(base: string, suffix: number): string {
  return `${base}${SEPARATOR}${suffix}`
}
