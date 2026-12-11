import type { Page } from '@playwright/test'

/**
 * Resolves once the route's reveal is over, so a box, a colour or a screenshot
 * reads the final frame. Three things move a page after it first paints:
 *
 * - the route's view transition (`document.activeViewTransition`);
 * - finite CSS and Web Animations (`document.getAnimations()`; infinite ones,
 *   spinners and the like, never finish and are skipped);
 * - framer's rise. `StaggerReveal`'s items arrive in the server HTML already
 *   at their start, faded out at inline `transform: translateY(8px)`, with no
 *   animation running yet, so the first two checks pass at once. Hydration
 *   then starts the rise, whose `y` framer steps on the main thread by
 *   rewriting the inline `translateY(…px)` (invisible to `getAnimations()`),
 *   and boxes read one after another catch the item mid-move: a goal
 *   headline's gaps read short by a fraction of a pixel or more (#632). Framer
 *   ends each item on inline `transform: none`, so no element may still carry
 *   an inline opacity beside a lone px `translateY`.
 *
 * The third check matches framer's own output, not any inline opacity and
 * transform: Radix's hidden form inputs (a Checkbox or Switch inside a form)
 * sit permanently at inline `opacity: 0; transform: translateX(-100%)`, and a
 * check on every such element never resolved on the goal edit page (#634).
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
    const framerRise = /^translateY\(-?[\d.e+-]+px\)$/
    return ![...document.querySelectorAll<HTMLElement>('[style*="translateY("]')].some(
      (el) => el.style.opacity !== '' && framerRise.test(el.style.transform),
    )
  })
}
