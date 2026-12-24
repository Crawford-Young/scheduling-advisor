import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteUser,
  renameUser,
  seedDeletableUser,
  userExists,
} from '../support/database'
import {
  E2E_TIMEZONE,
  FAKE_STRIPE_ROOT,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { FAKE_GOOGLE_REFUSED_TOKEN } from '../support/fake-google.mjs'
import { waitForHydration } from '../support/hydration'
import { settle } from '../support/settle'

// Deleting an account from Settings, against the fake Stripe and the fake
// Google. Every test deletes a person of its own.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const MIN_TAP_TARGET_PX = 44
const EDGE_TOLERANCE_PX = 1
const GOOGLE_NOTICE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."
const BILLING_FAILURE = 'We could not check your billing, so nothing was deleted. Try again.'

type Seed = Parameters<typeof seedDeletableUser>[0]
type Person = Awaited<ReturnType<typeof seedDeletableUser>>

/** What the fake Stripe holds for a customer. */
interface Billing {
  readonly customer: string
  readonly subscriptions: readonly string[]
  readonly fail?: boolean
}

/** Seeds a person and signs the browser in as them. */
type SignInAs = (seed: Seed) => Promise<Person>

const test = base.extend<{ readonly signInAs: SignInAs }>({
  timezoneId: E2E_TIMEZONE,
  signInAs: async ({ context, baseURL }, provide, testInfo) => {
    testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    const seeded: string[] = []
    await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
      INTRO_STORAGE_KEY,
    ] as const)
    await provide(async (seed) => {
      const person = await seedDeletableUser(seed)
      seeded.push(person.id)
      const value = await createSession(person.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      return person
    })
    for (const id of seeded) await deleteUser(id)
  },
})

test.beforeEach(() => {
  test.setTimeout(2 * COLD_ROUTE_TIMEOUT_MS)
})

function newBilling(fail = false): Billing {
  const id = crypto.randomUUID()
  return { customer: `cus_${id}`, subscriptions: [`sub_${id}`], fail }
}

async function setUpBilling(billing: Billing): Promise<void> {
  const response = await fetch(`${FAKE_STRIPE_ROOT}_fake/customer`, {
    method: 'POST',
    body: JSON.stringify(billing),
  })
  expect(response.ok).toBe(true)
}

/** The status of each subscription the fake Stripe holds for the customer. */
async function subscriptionStatuses(customer: string): Promise<readonly string[]> {
  const response = await fetch(`${FAKE_STRIPE_ROOT}_fake/customer?customer=${customer}`)
  const held = (await response.json()) as {
    readonly subscriptions: readonly { readonly status: string }[]
  }
  return held.subscriptions.map(({ status }) => status)
}

const deleteCard = (page: Page): Locator => page.locator('#delete-account')
const confirmDialog = (page: Page): Locator =>
  page.getByRole('alertdialog', { name: 'Delete your account?' })
const deleteButton = (dialog: Locator): Locator =>
  dialog.getByRole('button', { name: 'Delete account' })

async function openSettings(page: Page): Promise<Locator> {
  await page.goto('/settings', { timeout: COLD_ROUTE_TIMEOUT_MS })
  await waitForHydration(page, '#delete-account button')
  await settle(page)
  return deleteCard(page).getByRole('button', { name: 'Delete account' })
}

async function openDialog(page: Page): Promise<Locator> {
  await (await openSettings(page)).click()
  const dialog = confirmDialog(page)
  await expect(dialog).toBeVisible()
  await settle(page)
  return dialog
}

async function expectSignedOutGoodbye(page: Page): Promise<void> {
  await page.waitForURL('**/login?account=deleted', { timeout: COLD_ROUTE_TIMEOUT_MS })
  await expect(page.getByText('Your account is deleted.')).toBeVisible()
  await page.goto('/settings')
  await expect(page).toHaveURL(/\/login/)
}

test('a subscriber deletes the account and the subscription ends', async ({ page, signInAs }) => {
  const billing = newBilling()
  await setUpBilling(billing)
  const person = await signInAs({
    plan: 'starter',
    stripeCustomerId: billing.customer,
    credits: true,
  })
  const dialog = await openDialog(page)
  await expect(dialog).toContainText(
    "Your subscription ends now. Your 100 unused tokens are lost. There's no automatic refund.",
  )
  expect(await axeViolations(page)).toEqual([])

  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()

  await expectSignedOutGoodbye(page)
  expect(await userExists(person.id)).toBe(false)
  expect(await subscriptionStatuses(billing.customer)).toEqual(['canceled'])
})

test('nothing is deleted when billing cannot be checked, and it says so', async ({
  page,
  signInAs,
}) => {
  const billing = newBilling(true)
  await setUpBilling(billing)
  const person = await signInAs({ plan: 'starter', stripeCustomerId: billing.customer })
  const dialog = await openDialog(page)
  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()

  await expect(dialog.getByRole('alert')).toHaveText(BILLING_FAILURE, {
    timeout: COLD_ROUTE_TIMEOUT_MS,
  })
  await expect(deleteButton(dialog)).toBeEnabled()
  expect(await userExists(person.id)).toBe(true)
  expect(await subscriptionStatuses(billing.customer)).toEqual(['active'])
})

test('a wrong username deletes nothing', async ({ page, signInAs }) => {
  const person = await signInAs({ plan: null })
  const dialog = await openDialog(page)
  await dialog.getByRole('textbox').fill(`${person.username}x`)
  await expect(deleteButton(dialog)).toBeDisabled()
  await dialog.getByRole('textbox').press('Enter')

  // Renamed in another tab: this page still asks for the old username.
  await renameUser(person.id, `now_${person.id.slice(0, 8)}`)
  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'That is not your current username. Reload the page and try again.',
    { timeout: COLD_ROUTE_TIMEOUT_MS },
  )
  expect(await userExists(person.id)).toBe(true)
})

test('the account is deleted with a notice when Google refuses the revoke', async ({
  page,
  signInAs,
}) => {
  const person = await signInAs({ plan: null, googleRefreshToken: FAKE_GOOGLE_REFUSED_TOKEN })
  const dialog = await openDialog(page)
  await expect(dialog).toContainText('Events in your Google Calendar stay there.')
  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()

  const notice = page.getByRole('alertdialog', { name: 'Your account is deleted' })
  await expect(notice).toBeVisible({ timeout: COLD_ROUTE_TIMEOUT_MS })
  await expect(notice).toHaveAccessibleDescription(GOOGLE_NOTICE)
  expect(await userExists(person.id)).toBe(false)
  expect(await axeViolations(page)).toEqual([])
  await notice.getByRole('button', { name: 'OK' }).click()
  await expectSignedOutGoodbye(page)
})

test('no notice when Google takes the revoke', async ({ page, signInAs }) => {
  const person = await signInAs({ plan: null, googleRefreshToken: 'e2e-fake-refresh-token' })
  const dialog = await openDialog(page)
  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()
  await expectSignedOutGoodbye(page)
  expect(await userExists(person.id)).toBe(false)
})

test('a second tab with the dialog open says the session ended', async ({
  page,
  context,
  signInAs,
}) => {
  const person = await signInAs({ plan: null })
  const other = await context.newPage()
  const otherDialog = await openDialog(other)
  await otherDialog.getByRole('textbox').fill(person.username)
  const dialog = await openDialog(page)
  await dialog.getByRole('textbox').fill(person.username)
  await deleteButton(dialog).click()
  await page.waitForURL('**/login?account=deleted', { timeout: COLD_ROUTE_TIMEOUT_MS })

  await deleteButton(otherDialog).click()
  await expect(otherDialog).toBeHidden()
  await other.getByRole('button', { name: 'Sign in again' }).click()
  await expect(other).toHaveURL(/\/login/)
  await other.close()
})

test('the keyboard alone opens, leaves and confirms the dialog', async ({ page, signInAs }) => {
  const person = await signInAs({ plan: null })
  const opener = await openSettings(page)
  const dialog = confirmDialog(page)
  const field = dialog.getByRole('textbox')

  await opener.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(opener).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(field).toBeFocused()
  await page.keyboard.type(person.username)
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(deleteButton(dialog)).toBeFocused()
  await page.keyboard.press('Enter')
  await expectSignedOutGoodbye(page)
  expect(await userExists(person.id)).toBe(false)
})

// 200% zoom halves the CSS viewport: 1280 x 720 becomes 640 x 360.
const SMALL_SCREENS = [
  { name: '200% zoom', width: 640, height: 360 },
  { name: '320 px', width: 320, height: 568 },
] as const

for (const { name, ...viewport } of SMALL_SCREENS) {
  test(`the card and the dialog fit at ${name}`, async ({ page, signInAs }) => {
    await page.setViewportSize(viewport)
    const billing = newBilling()
    await setUpBilling(billing)
    await signInAs({
      plan: 'starter',
      stripeCustomerId: billing.customer,
      credits: true,
      googleRefreshToken: FAKE_GOOGLE_REFUSED_TOKEN,
    })
    const opener = await openSettings(page)
    await opener.scrollIntoViewIfNeeded()
    await expectReachable(opener, viewport)
    await expectNoSidewaysScroll(page.locator('html'))

    await opener.click()
    const dialog = confirmDialog(page)
    await expect(dialog).toBeVisible()
    await settle(page)
    await expectNoSidewaysScroll(page.locator('html'))
    await expectNoSidewaysScroll(dialog)
    for (const button of await dialog.getByRole('button').all()) {
      await button.scrollIntoViewIfNeeded()
      await expectReachable(button, viewport)
    }
  })
}

async function expectNoSidewaysScroll(element: Locator): Promise<void> {
  const extra = await element.evaluate((node) => node.scrollWidth - node.clientWidth)
  expect(extra).toBeLessThanOrEqual(0)
}

/** Large enough to tap and wholly on screen. */
async function expectReachable(
  button: Locator,
  viewport: { readonly width: number; readonly height: number },
): Promise<void> {
  await expect(button).toBeInViewport({ ratio: 1 })
  const box = (await button.boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - EDGE_TOLERANCE_PX)
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
}
