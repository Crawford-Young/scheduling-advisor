import { test, expect } from '@playwright/test'

test.describe('Onboarding flow', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('/api/calendar/events*', (route) => {
      if (route.request().method() === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ event: { id: 'new-evt', title: 'Run 5k' } }),
        })
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          events: [
            {
              id: 'standup',
              title: 'Team standup',
              start: new Date().toISOString(),
              end: new Date(Date.now() + 30 * 60000).toISOString(),
              calendarId: 'primary',
            },
          ],
        }),
      })
    })
  })

  test('login page renders and has Google sign-in button', async ({ page }) => {
    await page.goto('/login')
    await expect(page.getByRole('heading', { name: 'Cybond' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeVisible()
  })

  test('signed-out visitor sees the public home at / and can sign in', async ({
    page,
    request,
  }) => {
    expect((await request.get('/', { maxRedirects: 0 })).status()).toBe(200)
    await page.goto('/')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: 'Cybond', level: 1 })).toBeVisible()
    await page.getByRole('link', { name: /sign in/i }).click()
    await expect(page).toHaveURL(/\/login/)
  })
})
