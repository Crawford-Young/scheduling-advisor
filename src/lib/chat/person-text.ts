import { sanitizeUntrusted } from '@/lib/mcp/untrusted-content'

// One way to write the person's own text for Cy, so the same gear name reads
// the same in the gear list and in what a template needs. Text in, text out:
// it reads nothing and knows no gear module.

/** How much of a gear name Cy is sent, wherever it is sent. */
export const MAX_GEAR_NAME_CHARACTERS = 60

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

/**
 * `text` cut to one line of at most `maxCharacters`, with no double quote,
 * backslash, angle bracket or character that draws nothing left in it. Empty
 * when nothing readable is left.
 */
export function cleanPersonText(text: string, maxCharacters: number): string {
  const line = sanitizeUntrusted(text, Infinity)
    .replace(INVISIBLE, '')
    .replace(DOUBLE_QUOTES, INCH_MARK)
    .replace(BACKSLASHES, SLASH)
    .replace(ANGLE_BRACKETS, ' ')
    .replace(SPACES, ' ')
    .replace(LEADING_MARKS, '')
  return sanitizeUntrusted(line, maxCharacters)
}
