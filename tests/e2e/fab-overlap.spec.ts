import { expect, test } from '@playwright/test'
import { fabOverlaps } from './support/fab-overlap'

// The fab sits at the page's bottom-right; every probe lands inside its box.
const SR_ONLY_CSS = `
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border-width: 0; }
  .cq { container-type: inline-size; width: 100px; }
  @container (max-width: 200px) {
    .cq-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border-width: 0; }
  }
  .fab { position: fixed; right: 0; bottom: 0; width: 200px; height: 200px; }
  .probe { position: fixed; right: 20px; bottom: 20px; }
`

async function probe(page: import('@playwright/test').Page, inner: string): Promise<string[]> {
  await page.setContent(
    `<style>${SR_ONLY_CSS}</style>
     <div data-testid="chat-fab-wrapper"><button class="fab" aria-label="Ask Cy"></button></div>
     <main>${inner}</main>`,
  )
  return fabOverlaps(page)
}

test.describe('fabOverlaps hidden-text detection', () => {
  test('reports visible text under the fab', async ({ page }) => {
    const overlaps = await probe(page, '<p class="probe">Visible words</p>')
    expect(overlaps).toHaveLength(1)
    expect(overlaps[0]).toContain('Visible words')
  })

  test('ignores text hidden by the .sr-only class', async ({ page }) => {
    const overlaps = await probe(
      page,
      '<div class="probe"><span class="sr-only">Hidden</span></div>',
    )
    expect(overlaps).toEqual([])
  })

  test('ignores text hidden by the container-query sr-only variant', async ({ page }) => {
    const overlaps = await probe(
      page,
      '<div class="probe cq"><span class="cq-sr-only">Hidden</span></div>',
    )
    expect(overlaps).toEqual([])
  })

  test('ignores text inside an element hidden by the variant', async ({ page }) => {
    const overlaps = await probe(
      page,
      '<div class="probe cq"><span class="cq-sr-only"><b>Hidden</b></span></div>',
    )
    expect(overlaps).toEqual([])
  })
})
