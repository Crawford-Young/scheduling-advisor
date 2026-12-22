import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// cybond-specs#12: the Cy popup's header holds the title and its controls (the
// avatar too, above 420px); the model tier sits in the Chat options menu. From
// md New chat is a header button of its own (cybond-specs#16); a phone keeps it
// in the menu. From md the panel is at most 380px wide; below md it spans the
// viewport less a 16px gutter each side. Widths are layout, which only a real
// browser computes.
const PHONE_GUTTERS_PX = 32
const MAX_PANEL_PX = 380
const VIEWPORTS = [
  { name: 'phone', width: 375, height: 812, phone: true },
  { name: 'desktop', width: 1280, height: 800, phone: false },
] as const
// Enough to read a title by, not just a few letters of it (#141).
const MIN_TITLE_PX = 120
// line-clamp-2: a long title wraps between words, then stops.
const MAX_TITLE_LINES = 2
// Sub-pixel rounding between the box and the computed line height.
const LAYOUT_SLACK_PX = 1
const HEADER_CONTROLS = ['Chat options', 'Expand to full chat', 'Close panel'] as const
const NEW_CHAT = 'New chat'

/** The header's buttons at a width: New chat joins them from md. */
function headerControls(phone: boolean): readonly string[] {
  return phone ? HEADER_CONTROLS : [NEW_CHAT, ...HEADER_CONTROLS]
}

// How long one `open-chat` dispatch gets to open the panel before it is resent.
const OPEN_ATTEMPT_MS = 1_000

/** Opens the popup the way each width offers it: the fab from md, an `open-chat` event below. */
async function openPopup(page: Page, phone: boolean): Promise<void> {
  if (!phone) {
    await page.getByRole('button', { name: 'Open Cy' }).click()
    return
  }
  // The fab is hidden below md; the tab bar's Cy tab goes to /reflections instead,
  // and any `open-chat` dispatcher still opens the popup in place.
  await expect(page.getByRole('button', { name: 'Open Cy' })).toBeHidden()
  // An event sent before hydration has no listener yet: resend until it opens.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-chat')))
    await expect(page.getByRole('dialog', { name: 'Cy assistant' })).toBeVisible({
      timeout: OPEN_ATTEMPT_MS,
    })
  }).toPass()
}

for (const viewport of VIEWPORTS) {
  test(`the popup header leaves the title room on a ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto('/events')
    await openPopup(page, viewport.phone)
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    // Loaded, so the header shows the latest conversation's own title: the
    // composer, or the top-up link that replaces it at a zero balance.
    await expect(
      panel
        .getByRole('textbox', { name: 'Message Cy' })
        .or(panel.getByRole('link', { name: 'Get tokens' })),
    ).toBeVisible()

    const panelBox = await panel.boundingBox()
    const title = panel.getByTestId('chat-popup-title')
    const titleBox = await title.boundingBox()
    if (panelBox === null || titleBox === null) throw new Error('popup header not laid out')
    if (viewport.phone) {
      expect(panelBox.width).toBeCloseTo(viewport.width - PHONE_GUTTERS_PX, 0)
    } else {
      expect(panelBox.width).toBeLessThanOrEqual(MAX_PANEL_PX)
    }
    expect(titleBox.width).toBeGreaterThanOrEqual(MIN_TITLE_PX)

    // Whichever conversation is latest (other specs seed titled ones for this
    // user), its title wraps rather than running sideways out of its box, and
    // stops at two lines.
    const layout = await title.evaluate((el) => ({
      overflowsSideways: el.scrollWidth > el.clientWidth,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight),
    }))
    expect(layout.overflowsSideways, 'the title never runs out of its box').toBe(false)
    expect(titleBox.height, 'the title is at most two lines').toBeLessThanOrEqual(
      layout.lineHeight * MAX_TITLE_LINES + LAYOUT_SLACK_PX,
    )

    for (const name of headerControls(viewport.phone)) {
      const box = await panel.getByRole('button', { name, exact: true }).boundingBox()
      if (box === null) throw new Error(`${name} not laid out`)
      expect(box.x + box.width, `${name} stays inside the panel`).toBeLessThanOrEqual(
        panelBox.x + panelBox.width,
      )
    }
  })
}

for (const viewport of VIEWPORTS) {
  test(`New chat sits where a ${viewport.name} has room for it`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto('/events')
    await openPopup(page, viewport.phone)
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    const button = panel.getByRole('button', { name: NEW_CHAT, exact: true })
    const options = panel.getByRole('button', { name: 'Chat options', exact: true })
    const item = page.getByRole('menuitem', { name: NEW_CHAT })
    // Loaded first, so the header buttons are the settled ones.
    await expect(
      panel
        .getByRole('textbox', { name: 'Message Cy' })
        .or(panel.getByRole('link', { name: 'Get tokens' })),
    ).toBeVisible()
    // A fresh chat creates no row until the first send, so neither path writes.
    if (viewport.phone) {
      await expect(button).toHaveCount(0)
      await options.click()
      await item.click()
      await expect(panel.getByTestId('chat-popup-title')).toHaveText('Untitled')
    } else {
      await button.click()
      await expect(panel.getByTestId('chat-popup-title')).toHaveText('Untitled')
      await options.click()
      await expect(page.getByRole('menuitemradio', { name: 'Sonnet' })).toBeVisible()
      await expect(item).toHaveCount(0)
    }
  })
}
