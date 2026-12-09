import type { Page } from '@playwright/test'

/**
 * Every control or run of text in `main` whose visible box intersects the Cy
 * fab's box, as `tag "name" [left,top,right,bottom]` lines; empty when the
 * fab covers nothing. A box is cut down to what its scrolling ancestors let
 * show, so text scrolled out of a panel does not count.
 */
export function fabOverlaps(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const CONTROLS = 'a[href], button, input, select, textarea, [role="radio"], [role="switch"]'
    const NAME_LENGTH = 40
    // Layout rounds edges to fractions of a pixel.
    const SUBPIXEL_PX = 0.5
    const fab = document
      .querySelector('[data-testid="chat-fab-wrapper"] button')!
      .getBoundingClientRect()
    const overlaps: string[] = []
    for (const el of document.querySelector('main')!.querySelectorAll('*')) {
      if (getComputedStyle(el).visibility !== 'visible' || el.closest('.sr-only')) continue
      const boxes: DOMRect[] = el.matches(CONTROLS) ? [el.getBoundingClientRect()] : []
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || node.textContent?.trim() === '') continue
        const range = document.createRange()
        range.selectNodeContents(node)
        boxes.push(...range.getClientRects())
      }
      for (const box of boxes) {
        let { left, top, right, bottom } = box
        for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor)
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
          const clip = ancestor.getBoundingClientRect()
          left = Math.max(left, clip.left)
          top = Math.max(top, clip.top)
          right = Math.min(right, clip.right)
          bottom = Math.min(bottom, clip.bottom)
        }
        const shows = right - left > SUBPIXEL_PX && bottom - top > SUBPIXEL_PX
        const hits = left < fab.right && right > fab.left && top < fab.bottom && bottom > fab.top
        if (!shows || !hits) continue
        const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim()
        const edges = [left, top, right, bottom].map(Math.round).join(',')
        overlaps.push(`${el.tagName.toLowerCase()} "${name.slice(0, NAME_LENGTH)}" [${edges}]`)
      }
    }
    return overlaps
  })
}
