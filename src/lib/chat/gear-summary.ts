import { sanitizeUntrusted } from '@/lib/mcp/untrusted-content'
import { getMyGear } from '@/server/queries/gear'

/**
 * Cy's one reader of the signed-in person's gear (docs/agents/gear.md). It
 * hands back text, never a row, an id or a suggestion, and only the chat route
 * may import it (tests/unit/gear-privacy.test.ts).
 *
 * Titles and names are the person's own text, and a title was never under the
 * gear name rules, so nothing here trusts either: each is cut to one line with
 * no double quote, backslash or angle bracket left in it, then put in double
 * quotes. What stands outside quotes was written here, so text inside them
 * cannot pose as another group, another item or a note.
 */

const MAX_TITLE_CHARACTERS = 60
const MAX_NAME_CHARACTERS = 60
/** Twice what a person can list today; a guard on size, not a rule. */
const MAX_SUMMARY_ITEMS = 100

const OTHER_GROUP = 'Other gear'
const UNTITLED_GROUP = 'Untitled'

/** Double quote marks and what passes for one, the inch and ditto marks included. */
const DOUBLE_QUOTES =
  /["\u{ab}\u{bb}\u{2ba}\u{2dd}\u{2ee}\u{5f4}\u{201c}-\u{201f}\u{2033}\u{2034}\u{2036}\u{2037}\u{2057}\u{275d}\u{275e}\u{2760}\u{2e42}\u{3003}\u{301d}-\u{301f}\u{ff02}\u{1f676}-\u{1f678}]/gu
const INCH_MARK = "''"
/** Backslashes and what passes for one: the last character of a name could escape its quote. */
const BACKSLASHES = /[\\\u{2216}\u{29f5}\u{29f9}\u{fe68}\u{ff3c}]/gu
const SLASH = '/'
const ANGLE_BRACKETS =
  /[<>\u{2c2}\u{2c3}\u{2039}\u{203a}\u{2329}\u{232a}\u{276c}-\u{2771}\u{27e8}-\u{27eb}\u{3008}-\u{300b}\u{fe64}\u{fe65}\u{ff1c}\u{ff1e}]/gu
/**
 * What draws nothing and `sanitizeUntrusted` keeps for the MCP reads: every
 * default-ignorable and format character (joiners and variation selectors, so
 * an emoji may lose its style), broken surrogates, the blank braille pattern
 * and the object placeholder.
 */
const INVISIBLE = /[\p{DI}\p{Cf}\p{Cs}\u{2800}\u{fffc}]/gu
const SPACES = /\s+/gu
/** A combining mark with no letter before it would draw on the opening quote. */
const LEADING_MARKS = /^[\p{M}\s]+/u

interface GearGroup {
  /** As it is written: quoted when it is the person's text. */
  readonly heading: string
  readonly names: readonly string[]
}

function cleaned(text: string, maxCharacters: number): string {
  const line = sanitizeUntrusted(text, Infinity)
    .replace(INVISIBLE, '')
    .replace(DOUBLE_QUOTES, INCH_MARK)
    .replace(BACKSLASHES, SLASH)
    .replace(ANGLE_BRACKETS, ' ')
    .replace(SPACES, ' ')
    .replace(LEADING_MARKS, '')
  return sanitizeUntrusted(line, maxCharacters)
}

function quoted(text: string): string {
  return `"${text}"`
}

function readableNames(items: ReadonlyArray<{ readonly name: string }>): string[] {
  return items.map(({ name }) => cleaned(name, MAX_NAME_CHARACTERS)).filter((name) => name !== '')
}

/**
 * The signed-in person's gear, one line per group that has any; null when they
 * list none. A failed read throws.
 */
export async function getGearSummary(): Promise<string | null> {
  const { sections, other } = await getMyGear()
  const groups: GearGroup[] = [
    ...sections.map(({ title, items }) => {
      const name = cleaned(title, MAX_TITLE_CHARACTERS)
      return { heading: name === '' ? UNTITLED_GROUP : quoted(name), names: readableNames(items) }
    }),
    { heading: OTHER_GROUP, names: readableNames(other) },
  ]

  const lines: string[] = []
  let left = MAX_SUMMARY_ITEMS
  let unshown = 0
  for (const { heading, names } of groups) {
    const shown = names.slice(0, left)
    left -= shown.length
    unshown += names.length - shown.length
    if (shown.length > 0) lines.push(`${heading}: ${shown.map(quoted).join('; ')}`)
  }
  if (unshown > 0) lines.push(`(The list is longer: ${unshown} more not shown.)`)
  return lines.length > 0 ? lines.join('\n') : null
}
