import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { BLOCKER_RESOURCE, BLOCKER_SCOPE } from '@/server/oauth/config'
import { EXTENSION_CLIENT_ID, EXTENSION_REDIRECT_URI } from '@/server/oauth/extension-client'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteSession,
  deleteUser,
  seedOAuthUser,
  type OAuthUser,
} from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'
import { expect, test } from '../support/signed-in'

// Settings → Site blocking and the browser extension's connect (#841,
// docs/agents/site-blocking.md) on the real database. The extension itself is
// not here: its sign-in is the authorize URL it opens, and its redirect is
// answered by a route stub. Each test signs in as its own fresh user.

const THEMES = ['light', 'dark'] as const
const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const
// /settings and /oauth/consent may compile cold on the dev server.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const MIN_TARGET_PX = 44
const HTTP_OK = 200
const HTTP_UNAUTHORIZED = 401
const PKCE_VERIFIER_BYTES = 32
const SITE = 'video.example'
const LONG_SITE = `${'long-name-'.repeat(5)}end.example`
const STUB_PAGE = '<!doctype html><title>Redirect stub</title><p>Back in the extension.</p>'

let user: OAuthUser
let sessionToken: string

test.beforeEach(async ({ context, baseURL }) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  user = await seedOAuthUser('pro')
  sessionToken = await createSession(user.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: sessionToken, url: baseURL!, httpOnly: true, sameSite: 'Lax' },
  ])
})

test.afterEach(async () => {
  await deleteSession(sessionToken)
  await deleteUser(user.id)
})

function sectionOf(page: Page): Locator {
  return page.locator('#site-blocking')
}

/** Settings, scrolled to the section, once it answers a press. */
async function openSection(page: Page): Promise<Locator> {
  await page.goto('/settings#site-blocking')
  const section = sectionOf(page)
  await expect(section.getByRole('heading', { name: 'Site blocking' })).toBeVisible()
  return section
}

/** The Add dialog; pressed again until the page has hydrated. */
async function openAdd(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Add site' })
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await sectionOf(page).getByRole('button', { name: 'Add site' }).click()
    }
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  return dialog
}

async function addSite(page: Page, site: string, titles: readonly string[] = []): Promise<void> {
  const dialog = await openAdd(page)
  await dialog.getByLabel('Site', { exact: true }).fill(site)
  for (const title of titles) {
    await dialog.getByRole('combobox', { name: 'Open during' }).fill(title)
    await dialog.getByRole('button', { name: 'Add event title' }).click()
  }
  await dialog.getByRole('button', { name: 'Save site' }).click()
  await expect(dialog).toBeHidden()
}

/** Every button and field in view is at least 44px tall and wide. */
async function expectTargets(root: Locator): Promise<void> {
  const boxes = await root.locator('button:visible, input:visible').evaluateAll((nodes) =>
    nodes.map((node) => {
      const { width, height } = node.getBoundingClientRect()
      return { name: node.getAttribute('aria-label') ?? node.textContent, width, height }
    }),
  )
  expect(boxes.length).toBeGreaterThan(0)
  expect(boxes.filter(({ width, height }) => Math.min(width, height) < MIN_TARGET_PX)).toEqual([])
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test('adds, edits and removes a site, each change still there after a reload', async ({ page }) => {
  const section = await openSection(page)
  await expect(section.getByText('No sites are blocked.')).toBeVisible()

  await addSite(page, `https://www.${SITE}/watch?v=1`, ['Lunch', 'Gym'])
  await page.reload()
  await expect(section.getByText(SITE, { exact: true })).toBeVisible()
  await expect(section.getByText('Open during Lunch, Gym')).toBeVisible()

  const dialog = page.getByRole('dialog', { name: 'Edit site' })
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await section.getByRole('button', { name: `Edit ${SITE}` }).click({ timeout: 1_000 })
    }
    await expect(dialog).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  await dialog.getByRole('button', { name: 'Remove title Lunch' }).click()
  await dialog.getByRole('button', { name: 'Remove title Gym' }).click()
  await dialog.getByRole('button', { name: 'Save site' }).click()
  await expect(dialog).toBeHidden()
  await expect(section.getByText('Always blocked')).toBeVisible()

  await section.getByRole('button', { name: `Remove ${SITE}` }).click()
  const question = page.getByRole('alertdialog', { name: `Remove ${SITE}?` })
  await question.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(section.getByText('No sites are blocked.')).toBeVisible()
  await page.reload()
  await expect(section.getByText('No sites are blocked.')).toBeVisible()
})

test('the extension connects, reads the list, and stops at Disconnect', async ({
  page,
  context,
  request,
}) => {
  await openSection(page)
  await addSite(page, SITE, [user.eventTitle])
  await context.route(`${new URL(EXTENSION_REDIRECT_URI).origin}/**`, (route) =>
    route.fulfill({ status: HTTP_OK, contentType: 'text/html', body: STUB_PAGE }),
  )

  const verifier = randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')
  const state = randomUUID()
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: EXTENSION_CLIENT_ID,
    redirect_uri: EXTENSION_REDIRECT_URI,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: BLOCKER_SCOPE,
    state,
  })
  await page.goto(`/oauth/authorize?${query.toString()}`)
  await expect(
    page.getByRole('heading', { name: 'Connect Cybond Site Blocker to Cybond?' }),
  ).toBeVisible()
  await expect(page.getByText('See your site blocking list.')).toBeVisible()
  await expect(page.getByText('See your calendar.')).toHaveCount(0)
  await expectNoAxeViolations(page)
  await page.getByRole('button', { name: 'Allow', exact: true }).click()
  await page.waitForURL((url) => url.href.startsWith(`${EXTENSION_REDIRECT_URI}?`))
  const back = new URL(page.url())
  expect(back.searchParams.get('state')).toBe(state)

  const exchanged = await request.post('/api/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      code: back.searchParams.get('code')!,
      code_verifier: verifier,
      client_id: EXTENSION_CLIENT_ID,
      redirect_uri: EXTENSION_REDIRECT_URI,
    },
  })
  expect(exchanged.status()).toBe(HTTP_OK)
  const { access_token: token } = (await exchanged.json()) as { access_token: string }

  const path = new URL(BLOCKER_RESOURCE).pathname
  const headers = { authorization: `Bearer ${token}` }
  const read = await request.get(path, { headers })
  expect(read.status()).toBe(HTTP_OK)
  expect(((await read.json()) as { rules: unknown }).rules).toEqual([
    { domain: SITE, titles: [user.eventTitle] },
  ])
  const mcp = await request.post('/api/mcp', {
    headers: { ...headers, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  expect(mcp.status()).toBe(HTTP_UNAUTHORIZED)

  await page.goto('/settings#connected-apps')
  const apps = page.locator('#connected-apps')
  await apps.getByRole('button', { name: 'Disconnect Cybond Site Blocker' }).click()
  const question = page.getByRole('alertdialog', { name: 'Disconnect Cybond Site Blocker?' })
  await question.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(apps.getByText('No apps are connected.')).toBeVisible()
  expect((await request.get(path, { headers })).status()).toBe(HTTP_UNAUTHORIZED)
})

for (const theme of THEMES) {
  for (const viewport of WIDTHS) {
    test(`has no axe violations and 44px targets, ${theme}, ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      const section = await openSection(page)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expectNoAxeViolations(page)

      await addSite(page, SITE, ['Lunch', 'Gym'])
      await addSite(page, LONG_SITE)
      await expect(section.getByRole('listitem')).toHaveCount(2)
      await expectNoAxeViolations(page)
      await expectTargets(section)
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow).toBe(0)

      const dialog = await openAdd(page)
      await dialog.getByRole('combobox', { name: 'Open during' }).fill('Lunch')
      await dialog.getByRole('button', { name: 'Add event title' }).click()
      await expectNoAxeViolations(page)
      await expectTargets(dialog)
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialog).toBeHidden()

      await section.getByRole('button', { name: `Remove ${SITE}` }).click()
      const question = page.getByRole('alertdialog', { name: `Remove ${SITE}?` })
      await expect(question).toBeVisible()
      await expectNoAxeViolations(page)
      await expectTargets(question)
    })
  }
}
