/** Ends every prefix, so no slug's prefix can begin another slug's. */
export const TITLE_PREFIX_TERMINATOR = ':'

const FORBIDDEN = new RegExp(`[${TITLE_PREFIX_TERMINATOR}%_\\\\]`)

/**
 * The title prefix of one e2e test: `<scope> <slug>:`. `deleteEventsTitled` and
 * `eventsTitled` match by prefix, so the terminator is what stops `long press`
 * from matching `long press release`. A slug holding the terminator or a LIKE
 * wildcard would undo that, so it throws; a scope is checked the same way.
 * Scopes must also never nest at a space ("E2E" and "E2E select"): each spec
 * owns one distinct scope.
 */
export function titlePrefix(scope: string, slug: string): string {
  for (const [label, part] of [
    ['Scope', scope],
    ['Slug', slug],
  ] as const) {
    if (FORBIDDEN.test(part)) {
      throw new Error(`${label} "${part}" holds a character that breaks prefix matching`)
    }
  }
  return `${scope} ${slug}${TITLE_PREFIX_TERMINATOR}`
}
