import type { Page } from '@playwright/test'

/**
 * Resolves once the route's reveal is over, so a box, a colour or a screenshot
 * reads the final frame. Three things move a page after it first paints:
 *
 * - the route's view transition (`document.activeViewTransition`);
 * - finite CSS and Web Animations (`document.getAnimations()`; infinite ones,
 *   spinners and the like, never finish and are skipped);
 * - `StaggerReveal`'s framer-motion items, which rise 8px and fade in on an
 *   index-staggered delay. Framer drives `y` and `opacity` through inline
 *   styles from its own frame loop, so `getAnimations()` cannot see them, and
 *   siblings in different items sit at different offsets mid-reveal: a gap
 *   between two such blocks reads short by a fraction of the 8px rise (#632).
 *   Framer ends each item on inline `opacity: 1; transform: none`.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    if ((document as Document & { activeViewTransition?: unknown }).activeViewTransition) {
      return false
    }
    const animating = document
      .getAnimations()
      .some((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)
    if (animating) return false
    return ![
      ...document.querySelectorAll<HTMLElement>('[style*="opacity"][style*="transform"]'),
    ].some((el) => {
      const computed = getComputedStyle(el)
      return computed.transform !== 'none' || computed.opacity !== '1'
    })
  })
}
