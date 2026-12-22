import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// The Cy popup stays the top surface while a route changes. A view transition
// paints its groups above the whole document, so only a real browser shows it.
// The transition is held still and the panel's pixels compared with those at rest.
// The desktop width is narrow enough that the centred page column runs under
// the panel.
const VIEWPORTS = [
  { name: 'desktop', width: 900, height: 700, nav: 'aside[aria-label="Main sidebar"]' },
  { name: 'phone', width: 375, height: 812, nav: 'nav[aria-label="Main"]' },
] as const
// How long one `open-chat` dispatch gets to open the panel before it is resent.
const OPEN_ATTEMPT_MS = 1_000
// Clears the panel's rounded corners, which show the page behind them.
const CORNER_INSET_PX = 12

// A separate layer resamples the avatars by a few levels of 255; a covered panel
// differs by far more.
const CHANNEL_TOLERANCE = 8
// Canvas pixel data is four bytes a pixel; alpha is not compared.
const BYTES_PER_PIXEL = 4
const COLOUR_CHANNELS = [0, 1, 2] as const
// Just short of its end an arriving group is opaque and its animation not over.
const BEFORE_END_MS = 1

/** How many pixels of two same-sized screenshots differ beyond the tolerance. */
async function changedPixels(page: Page, before: Buffer, after: Buffer): Promise<number> {
  return page.evaluate(
    async ({ images, tolerance, bytesPerPixel, channels }) => {
      const [a, b] = await Promise.all(
        images.map(async (data) => {
          const image = new Image()
          image.src = `data:image/png;base64,${data}`
          await image.decode()
          const context = new OffscreenCanvas(image.width, image.height).getContext('2d')!
          context.drawImage(image, 0, 0)
          return context.getImageData(0, 0, image.width, image.height).data
        }),
      )
      let changed = 0
      for (let i = 0; i < a!.length; i += bytesPerPixel) {
        const delta = Math.max(...channels.map((k) => Math.abs(a![i + k]! - b![i + k]!)))
        if (delta > tolerance) changed += 1
      }
      return changed
    },
    {
      images: [before.toString('base64'), after.toString('base64')],
      tolerance: CHANNEL_TOLERANCE,
      bytesPerPixel: BYTES_PER_PIXEL,
      channels: COLOUR_CHANNELS,
    },
  )
}

/** Pauses the next view transition with every group fully painted. */
async function holdNextViewTransition(page: Page): Promise<void> {
  await page.evaluate((beforeEndMs) => {
    const start = document.startViewTransition.bind(document)
    document.startViewTransition = ((update: ViewTransitionUpdateCallback) => {
      const transition = start(update)
      void transition.ready.then(() => {
        for (const animation of document.getAnimations()) {
          const effect = animation.effect as KeyframeEffect
          if (!effect.pseudoElement?.startsWith('::view-transition')) continue
          animation.pause()
          // Arriving content at its end (opaque), leaving content at its start.
          const arriving = effect.pseudoElement.startsWith('::view-transition-new')
          animation.currentTime = arriving
            ? Number(effect.getComputedTiming().endTime) - beforeEndMs
            : 0
        }
        document.documentElement.dataset.vtHeld = 'true'
      })
      return transition
    }) as Document['startViewTransition']
  }, BEFORE_END_MS)
}

for (const viewport of VIEWPORTS) {
  test(`the chat popup stays on top while the route changes, ${viewport.name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto('/events')
    const panel = page.getByRole('dialog', { name: 'Cy assistant' })
    // The fab is hidden below md, and an event sent before hydration is lost.
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-chat')))
      await expect(panel).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
    }).toPass()
    await expect(
      panel
        .getByRole('textbox', { name: 'Message Cy' })
        .or(panel.getByRole('link', { name: 'Get tokens' })),
    ).toBeVisible()
    const box = await panel.boundingBox()
    if (box === null) throw new Error('popup not laid out')
    const clip = {
      x: box.x + CORNER_INSET_PX,
      y: box.y + CORNER_INSET_PX,
      width: box.width - 2 * CORNER_INSET_PX,
      height: box.height - 2 * CORNER_INSET_PX,
    }
    await page.mouse.move(0, 0)
    // Following the link takes focus from the composer, so rest without it too.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    // At rest once the panel's transitions (slide-in, focus ring) have finished.
    await panel.evaluate((element) =>
      Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)),
    )
    const atRest = await page.screenshot({ clip })

    await holdNextViewTransition(page)
    await page.locator(`${viewport.nav} a[href="/friends"]`).click()
    await expect(page.locator('html[data-vt-held="true"]')).toBeAttached()
    await page.mouse.move(0, 0)
    const held = await page.screenshot({ clip })
    expect(await changedPixels(page, atRest, held)).toBe(0)
  })
}
