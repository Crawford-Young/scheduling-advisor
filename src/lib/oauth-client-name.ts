// How an OAuth client's self-chosen name is shown to a person (cybond-specs#37,
// design note §5 and §11 "Phishing client names"). Pure, client-safe. The
// name comes from a DCR body or a CIMD document, so it is cleaned of anything
// that can change what the reader sees (controls, bidi overrides and
// isolates, zero-width characters: Unicode Cc and Cf), whitespace is
// collapsed, and it is capped. React renders it as text, never markup.

export const MAX_DISPLAYED_NAME_LENGTH = 40
export const UNNAMED_CLIENT = 'Unnamed app'

const INVISIBLE = /[\p{Cc}\p{Cf}]/gu
const WHITESPACE_RUN = /\s+/gu
const ELLIPSIS = '…'

export function displayClientName(raw: string): string {
  const cleaned = raw.replace(WHITESPACE_RUN, ' ').replace(INVISIBLE, '').trim()
  if (cleaned === '') return UNNAMED_CLIENT
  const chars = Array.from(cleaned)
  if (chars.length <= MAX_DISPLAYED_NAME_LENGTH) return cleaned
  return `${chars.slice(0, MAX_DISPLAYED_NAME_LENGTH).join('').trimEnd()}${ELLIPSIS}`
}
