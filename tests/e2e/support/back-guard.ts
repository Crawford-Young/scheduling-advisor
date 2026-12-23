import type { Page } from '@playwright/test'

/**
 * The event editor's own history entries (`src/lib/back-guard.ts`) go a moment
 * after it closes, sooner than a person's next step. A script that navigates
 * right away has its navigation cancelled by that step back, so wait here first.
 */
export async function backGuardGone(page: Page): Promise<void> {
  await page.waitForFunction(() => !('backGuard' in ((window.history.state as object) ?? {})))
}
