import type { Locator } from '@playwright/test'

/** One provider's row in Settings' Integrations list, which holds several with the same buttons. */
export function integrationRow(section: Locator, label: string): Locator {
  return section
    .locator('.divide-y > *')
    .filter({ has: section.page().getByText(label, { exact: true }) })
}
