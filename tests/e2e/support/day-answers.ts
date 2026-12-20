import { expect, type Locator, type Page } from '@playwright/test'
import { DAY_EVENTS_OPEN_STORAGE_KEY } from '@/hooks/use-day-events-open'

// The day check-in's Did / Didn't list is collapsed until opened (#800); its
// disclosure button is named by the counts.
export const DAY_ANSWERS_STORAGE_KEY = DAY_EVENTS_OPEN_STORAGE_KEY
export const DAY_ANSWERS_TOGGLE_NAME = /^Did(?: \d+ · Didn't \d+| \/ Didn't · none answered yet)$/
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
const EXPAND_TIMEOUT_MS = 10_000

export function answersToggle(page: Page): Locator {
  return page.getByRole('button', { name: DAY_ANSWERS_TOGGLE_NAME })
}

/** Opens the list when it is collapsed, retrying a click that landed before hydration. */
export async function expandAnswers(page: Page): Promise<void> {
  const toggle = answersToggle(page)
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', {
      timeout: HYDRATION_ATTEMPT_TIMEOUT_MS,
    })
  }).toPass({ timeout: EXPAND_TIMEOUT_MS })
}
