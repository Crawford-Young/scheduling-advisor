import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The library's switch is 20px tall, its small colour swatch 20px and the
// "All day" label 14px. happy-dom does no layout, so this pins the rules that
// raise each hit area to 24px. In a browser,
// tests/e2e/signed-in/narrow-and-targets.spec.ts taps only above and below the
// centre of the first switch on /settings: no width, swatch or label.
const CSS = readFileSync(path.join(process.cwd(), 'src/app/globals.css'), 'utf8')

/** The declarations of the rule whose selector list is `selectors`. */
function rule(...selectors: readonly string[]): string {
  const flat = CSS.replace(/[ \n]+/g, ' ')
  const head = `${selectors.join(', ')} {`
  const at = flat.indexOf(head)
  return at < 0 ? '' : flat.slice(at + head.length, flat.indexOf('}', at))
}

describe('touch targets under 24px', () => {
  it('grows the hit area of switches and colour swatches without changing their box', () => {
    const after = rule("button[role='switch']::after", "button[aria-label^='Color: ']::after")
    expect(after).toContain("content: ''")
    expect(after).toContain('position: absolute')
    expect(after).toContain('min-width: 24px')
    expect(after).toContain('min-height: 24px')
    expect(rule("button[role='switch']", "button[aria-label^='Color: ']")).toContain(
      'position: relative',
    )
  })

  it("grows a switch's own label and gives the space back", () => {
    const label = rule("[role='switch'] + label")
    expect(label).toContain('padding-block: 5px')
    expect(label).toContain('margin-block: -5px')
  })
})
