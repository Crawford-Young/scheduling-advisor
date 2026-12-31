/** The little of markdown a reply of Cy is drawn with: bold, lists and links. No HTML. */

export interface Span {
  readonly text: string
  readonly bold?: true
  /** Always https. */
  readonly url?: string
}

const HEADING = /^#{1,6} +(.*)$/
const BULLET = /^(\s*)[-*] +/
const MARKED =
  /\*\*(\S(?:[^*]*[^\s*])?)\*\*|\[([^\]]+)\]\(([^()\s]+)\)|(https:\/\/[^\s<>()[\]*]*[^\s<>()[\]*.,;:!?'"])/g

function spansOf(line: string): readonly Span[] {
  const spans: Span[] = []
  let from = 0
  for (const match of line.matchAll(MARKED)) {
    const [whole, bold, name, target, address] = match
    if (match.index > from) spans.push({ text: line.slice(from, match.index) })
    from = match.index + whole.length
    if (bold !== undefined) spans.push({ text: bold, bold: true })
    else if (address !== undefined) spans.push({ text: address, url: address })
    else if (target!.startsWith('https://')) spans.push({ text: name!, url: target! })
    else spans.push({ text: name! })
  }
  if (from < line.length) spans.push({ text: line.slice(from) })
  return spans
}

/** A line each; one without spans is a gap. */
export function richLines(text: string): readonly (readonly Span[])[] {
  return text.split('\n').map((line) => {
    const heading = HEADING.exec(line)
    return heading === null
      ? spansOf(line.replace(BULLET, '$1• '))
      : [{ text: heading[1]!, bold: true }]
  })
}
