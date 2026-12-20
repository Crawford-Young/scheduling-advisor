import type { Page } from '@playwright/test'

const HYDRATION_TIMEOUT_MS = 30_000

/**
 * Waits until React has attached its handlers to every element `selector`
 * matches (at least one). A press on a client component before then is lost:
 * the server HTML is clickable but React's handler (and the router's, for a
 * link) is not yet wired, so the click neither navigates nor toggles.
 */
export async function waitForHydration(
  page: Page,
  selector: string,
  timeout: number = HYDRATION_TIMEOUT_MS,
): Promise<void> {
  await page.waitForFunction(
    (css) => {
      const found = [...document.querySelectorAll(css)]
      return (
        found.length > 0 &&
        found.every((element) => Object.keys(element).some((key) => key.startsWith('__reactProps')))
      )
    },
    selector,
    { timeout },
  )
}
