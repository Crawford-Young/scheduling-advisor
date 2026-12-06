import { test, expect } from '../support/signed-in'

// cybond-specs#12: the Cy popup is at most 380px wide at every viewport, and
// its header holds the avatar, the title and four controls. Widths are layout,
// which only a real browser computes.
const VIEWPORTS = [
  { name: 'phone', width: 375, height: 812 },
  { name: 'desktop', width: 1280, height: 800 },
] as const
// Enough for a few letters and the ellipsis: never squeezed to nothing.
const MIN_TITLE_PX = 40
const HEADER_CONTROLS = ['New chat', 'Model', 'Expand to full chat', 'Close panel'] as const

for (const viewport of VIEWPORTS) {
  test(`the popup header leaves the title room on a ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto('/habits')
    await page.getByRole('button', { name: 'Open Cy' }).click()
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    await expect(panel.getByRole('button', { name: 'Expand to full chat' })).toBeVisible()

    const panelBox = await panel.boundingBox()
    const titleBox = await panel.getByTestId('chat-popup-title').boundingBox()
    if (panelBox === null || titleBox === null) throw new Error('popup header not laid out')
    expect(titleBox.width).toBeGreaterThanOrEqual(MIN_TITLE_PX)
    // The title wraps rather than ellipsising: its text is never clipped.
    const clipped = await panel
      .getByTestId('chat-popup-title')
      .evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)
    expect(clipped, 'the title reads in full').toBe(false)
    // "Untitled" is one word: it fits on one line rather than breaking mid-word.
    const lineHeight = await panel
      .getByTestId('chat-popup-title')
      .evaluate((el) => parseFloat(getComputedStyle(el).lineHeight))
    expect(titleBox.height, 'the title is not split across lines').toBeLessThan(lineHeight * 1.5)

    for (const name of HEADER_CONTROLS) {
      const control =
        name === 'Model'
          ? panel.getByRole('combobox', { name })
          : panel.getByRole('button', { name, exact: true })
      const box = await control.boundingBox()
      if (box === null) throw new Error(`${name} not laid out`)
      expect(box.x + box.width, `${name} stays inside the panel`).toBeLessThanOrEqual(
        panelBox.x + panelBox.width,
      )
    }
  })
}
