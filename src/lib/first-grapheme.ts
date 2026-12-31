/**
 * The first character of `text` as a reader sees it: an emoji, a flag or an
 * accented letter stays whole. Spaces before it don't count; empty for blank text.
 * A browser without `Intl.Segmenter` takes the first code point.
 */
export function firstGrapheme(text: string): string {
  const trimmed = text.trimStart()
  if (typeof Intl.Segmenter !== 'function') return Array.from(trimmed)[0] ?? ''
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
  return segmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment ?? ''
}
