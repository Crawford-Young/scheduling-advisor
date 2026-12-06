import { test, expect } from '@playwright/test'

// The installable app (cybond-specs#5). A browser fetches the manifest, its
// icons and the service worker without the session cookie, so each must be
// served to a signed-out visitor rather than redirected to /login.

test('the home page links the web app manifest', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    'href',
    '/manifest.webmanifest',
  )
})

test('the manifest is served signed-out and names an icon that is served too', async ({
  request,
}) => {
  const response = await request.get('/manifest.webmanifest')
  expect(response.status()).toBe(200)
  const manifest = (await response.json()) as {
    name: string
    display: string
    icons: { src: string }[]
  }
  expect(manifest.name).toBe('Cybond')
  expect(manifest.display).toBe('standalone')
  for (const icon of manifest.icons) {
    const iconResponse = await request.get(icon.src)
    expect(iconResponse.status()).toBe(200)
    expect(iconResponse.headers()['content-type']).toContain('image/png')
  }
})

test('the push service worker is served signed-out as JavaScript', async ({ request }) => {
  const response = await request.get('/sw.js', { maxRedirects: 0 })
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toContain('javascript')
  expect(await response.text()).toContain("addEventListener('push'")
})

test('iOS gets its home-screen icon', async ({ page, request }) => {
  await page.goto('/')
  const href = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href')
  expect(href).toBeTruthy()
  const response = await request.get(href as string)
  expect(response.status()).toBe(200)
})
