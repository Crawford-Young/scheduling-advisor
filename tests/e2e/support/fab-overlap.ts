import type { Page } from '@playwright/test'

/**
 * Every control or run of text in `main` whose visible box intersects the Cy
 * fab's box, as `tag "name" [left,top,right,bottom]` lines; empty when the
 * fab covers nothing. A box is cut down to what its scrolling ancestors let
 * show, so text scrolled out of a panel does not count.
 */
export function fabOverlaps(page: Page): Promise<string[]> {
  return coveredBy(page, '[data-testid="chat-fab-wrapper"] button', ['main'])
}

/**
 * Every control or run of text inside the `scopes` (each match of each
 * selector, the match itself included) whose visible box intersects the box
 * of the first `cover` match, as `tag "name" [left,top,right,bottom]` lines;
 * empty when it covers nothing. Clipped by scrolling ancestors as above.
 */
export function coveredBy(page: Page, cover: string, scopes: readonly string[]): Promise<string[]> {
  return page.evaluate(
    ([coverSelector, scopeSelectors]) => {
      const CONTROLS = 'a[href], button, input, select, textarea, [role="radio"], [role="switch"]'
      const NAME_LENGTH = 40
      // Layout rounds edges to fractions of a pixel.
      const SUBPIXEL_PX = 0.5
      const covering = document.querySelector(coverSelector)!.getBoundingClientRect()
      const elements = new Set<Element>()
      for (const selector of scopeSelectors) {
        for (const scope of document.querySelectorAll(selector)) {
          elements.add(scope)
          for (const el of scope.querySelectorAll('*')) elements.add(el)
        }
      }
      const overlaps: string[] = []
      for (const el of elements) {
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
          const hits =
            left < covering.right &&
            right > covering.left &&
            top < covering.bottom &&
            bottom > covering.top
          if (!shows || !hits) continue
          const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim()
          const edges = [left, top, right, bottom].map(Math.round).join(',')
          overlaps.push(`${el.tagName.toLowerCase()} "${name.slice(0, NAME_LENGTH)}" [${edges}]`)
        }
      }
      return overlaps
    },
    [cover, scopes] as const,
  )
}
