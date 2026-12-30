import { createRequire } from 'node:module'
import type { Page } from '@playwright/test'

const WCAG_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

// axe-core ships with jest-axe (a dev dependency already), resolved from there
// because pnpm does not hoist it to the root.
const fromJestAxe = createRequire(createRequire(import.meta.url).resolve('jest-axe'))
export const AXE_SOURCE = fromJestAxe.resolve('axe-core/axe.min.js')

interface AxeViolation {
  readonly id: string
  readonly nodes: readonly { readonly target: readonly string[] }[]
}

/** Runs axe (WCAG 2.1 AA, contrast included) on the page; one `rule: selector` line per node. */
export async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.addScriptTag({ path: AXE_SOURCE })
  const violations = await page.evaluate(async (tags) => {
    const axe = (window as unknown as { axe: { run: (...args: unknown[]) => Promise<unknown> } })
      .axe
    const result = (await axe.run(document, { runOnly: { type: 'tag', values: tags } })) as {
      violations: AxeViolation[]
    }
    return result.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => ({ target: n.target })),
    }))
  }, WCAG_AA_TAGS)
  return violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`))
}
