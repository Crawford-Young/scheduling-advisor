import type { Page } from '@playwright/test'

/**
 * Resolves once the route's reveal is over, so a box, a colour or a screenshot
 * reads the final frame. Three things move a page after it first paints:
 *
 * - the route's view transition (`document.activeViewTransition`);
 * - finite CSS and Web Animations (`document.getAnimations()`; infinite ones,
 *   spinners and the like, never finish and are skipped);
 * - the window before hydration. `StaggerReveal`'s items arrive in the server
 *   HTML already at their start, inline `opacity: 0; transform: translateY(8px)`,
 *   with no animation running yet, so the first two checks pass at once.
 *   Hydration then starts framer's rise (WAAPI, which `getAnimations()` does
 *   see), and boxes read one after another catch the item mid-move: a goal
 *   headline's gaps read short by a fraction of a pixel or more (#632, shown by
 *   a probe of the real StaggerReveal: SSR, then hydrate). Framer ends each item
 *   on inline `opacity: 1; transform: none`, so waiting for that covers it.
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
