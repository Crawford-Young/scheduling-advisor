import { cleanPersonText, MAX_GEAR_NAME_CHARACTERS } from '@/lib/chat/person-text'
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
/** Twice what a person can list today; a guard on size, not a rule. */
const MAX_SUMMARY_ITEMS = 100

const OTHER_GROUP = 'Other gear'
const UNTITLED_GROUP = 'Untitled'

interface GearGroup {
  /** As it is written: quoted when it is the person's text. */
  readonly heading: string
  readonly names: readonly string[]
}

function quoted(text: string): string {
  return `"${text}"`
}

function readableNames(items: ReadonlyArray<{ readonly name: string }>): string[] {
  return items
    .map(({ name }) => cleanPersonText(name, MAX_GEAR_NAME_CHARACTERS))
    .filter((name) => name !== '')
}

/**
 * The signed-in person's gear, one line per group that has any; null when they
 * list none. A failed read throws.
 */
export async function getGearSummary(): Promise<string | null> {
  const { sections, other } = await getMyGear()
  const groups: GearGroup[] = [
    ...sections.map(({ title, items }) => {
      const name = cleanPersonText(title, MAX_TITLE_CHARACTERS)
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
