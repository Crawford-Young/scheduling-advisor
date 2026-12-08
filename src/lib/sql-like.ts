// Pure: no db, no auth, no server imports. It lives apart from the queries
// that use it so a module needing only the escape (the read core) does not
// pull in the profile queries.

const LIKE_BACKSLASH_PATTERN = /\\/g
const LIKE_PERCENT_PATTERN = /%/g
const LIKE_UNDERSCORE_PATTERN = /_/g

/**
 * Escapes SQL LIKE wildcards (`\`, `%`, `_`) so raw user input can be safely
 * embedded in an `ilike` pattern. Backslash must be escaped first, otherwise
 * the backslashes introduced by escaping `%`/`_` would themselves be escaped.
 */
export function escapeLikePattern(input: string): string {
  return input
    .replace(LIKE_BACKSLASH_PATTERN, '\\\\')
    .replace(LIKE_PERCENT_PATTERN, '\\%')
    .replace(LIKE_UNDERSCORE_PATTERN, '\\_')
}
