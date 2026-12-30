// Numbers as a person types them into a text field. Pure and client-safe.
// A comma and a dot both mark decimals. One mark followed by exactly three
// digits ("1,000", "1.000") could also mark thousands, and so could two marks
// or a space, so those are refused with what to type instead.

export const NOT_A_NUMBER = 'Enter a number'
const NO_THOUSANDS_MARKS = 'Write it with no thousands marks'

const PLAIN = /^-?(?:\d+[.,]?\d*|[.,]\d+)$/
const READS_TWO_WAYS = /^-?[1-9]\d{0,2}[.,]\d{3}$/
const GROUPED = /^-?\d[\d\s.,']*$/

interface ReadNumber {
  readonly value: number
}
interface UnreadNumber {
  readonly error: string
}
export type TypedNumber = ReadNumber | UnreadNumber

/** What to type instead of a number such as "1,500": the whole number, or the decimal. */
function twoWaysError(text: string): string {
  const [whole, fraction] = text.split(/[.,]/) as [string, string]
  const mark = text.charAt(whole.length)
  const short = fraction.replace(/0+$/, '')
  // A fraction that still has three digits takes a fourth, so it reads one way.
  const tail = short.length === fraction.length ? `${short}0` : short
  const decimal = tail === '' ? whole : `${whole}${mark}${tail}`
  return `Write ${whole}${fraction} or ${decimal} instead of ${text}`
}

/** The typed text as a number (negatives included, for the field to refuse), or why not. */
export function parseTypedNumber(typed: string): TypedNumber {
  const text = typed.trim()
  if (!PLAIN.test(text)) return { error: GROUPED.test(text) ? NO_THOUSANDS_MARKS : NOT_A_NUMBER }
  if (READS_TWO_WAYS.test(text)) return { error: twoWaysError(text) }
  const value = Number(text.replace(',', '.'))
  return Number.isFinite(value) ? { value } : { error: NOT_A_NUMBER }
}

/** A number as a field is pre-filled with it: text that `parseTypedNumber` reads back. */
export function boxText(value: number): string {
  const text = String(value)
  return READS_TWO_WAYS.test(text) ? `${text}0` : text
}
