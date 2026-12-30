import { readFile } from 'node:fs/promises'
import type { BrowserContext, Page } from '@playwright/test'
import type { BlockedSites } from '@/lib/site-blocking'
import { AXE_SOURCE, axeViolations } from '../support/axe'
import {
  createSession,
  deleteUser,
  endConnectionsOf,
  seedBlockedSite,
  seedOAuthUser,
  seedTimedEvent,
  setAccountPlan,
} from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'
import {
  extensionPage,
  openExtensionBrowser,
  startNetwork,
  type TestNetwork,
} from '../support/extension'
import { expect, test as base } from '../support/signed-in'

// The browser extension (extension/, docs/agents/site-blocking.md) as built, in
// a real Chromium, against the real app and database: the sign-in window, the
// blocking, and what it does while Cybond cannot be reached.

const THEMES = ['light', 'dark'] as const
const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const
const TEST_TIMEOUT_MS = 240_000
// /oauth/consent may compile cold on the dev server.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
// Chrome holds an alarm to at least half a minute from when it was set.
const TO_EDGE_MS = 45_000
const EDGE_TIMEOUT_MS = 90_000
const MIN_TARGET_PX = 44
const HTTP_TOO_MANY = 429
const HTTP_UNAVAILABLE = 503

/** The person allows the extension on this one. */
const SITE = 'video.example'
/** And not on this one. */
const PLAIN_SITE = 'games.example'
const FREE_SITE = 'news.example'
const TITLE = 'Lesson'
const BLOCKED_PAGE = extensionPage(`blocked.html?site=${SITE}`)

interface Extension {
  readonly context: BrowserContext
  readonly network: TestNetwork
  readonly userId: string
  /** The options page, signed in, with access given for SITE. */
  readonly options: Page
  /** Errors the extension's own pages wrote to the console, a refused script or style too. */
  readonly errors: readonly string[]
}

const test = base.extend<{ readonly extension: Extension }>({
  extension: async ({ baseURL }, provide, testInfo) => {
    testInfo.setTimeout(TEST_TIMEOUT_MS)
    const { id: userId } = await seedOAuthUser('pro')
    await seedBlockedSite(userId, SITE, [TITLE])
    await seedBlockedSite(userId, PLAIN_SITE)
    const network = await startNetwork(baseURL!)
    const { context, options } = await openExtensionBrowser({
      appOrigin: baseURL!,
      grantable: SITE,
      network,
      folder: testInfo.outputPath('browser'),
    })
    const errors: string[] = []
    context.on('console', (message) => {
      const from = message.page()?.url() ?? ''
      if (message.type() === 'error' && from.startsWith(extensionPage(''))) {
        errors.push(message.text())
      }
    })
    context.on('weberror', (error) => errors.push(String(error.error())))
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: await createSession(userId),
        url: baseURL!,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    try {
      await signIn(context, options)
      await provide({ context, network, userId, options, errors })
    } finally {
      await context.close()
      await network.close()
      await deleteUser(userId)
    }
  },
})

/** Through the browser's own sign-in window, to a list and access to SITE. */
async function signIn(context: BrowserContext, options: Page): Promise<void> {
  await expect(options.getByText('Not signed in: nothing is blocked')).toBeVisible()
  const opened = context.waitForEvent('page')
  await options.getByRole('button', { name: 'Sign in to Cybond' }).click()
  const consent = await opened
  await expect(
    consent.getByRole('heading', { name: 'Connect Cybond Site Blocker to Cybond?' }),
  ).toBeVisible({ timeout: COLD_ROUTE_TIMEOUT_MS })
  await consent.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(options.getByText('Signed in to Cybond')).toBeVisible({
    timeout: COLD_ROUTE_TIMEOUT_MS,
  })
  const allow = options.getByRole('button', { name: `Allow access to ${SITE}` })
  await allow.click({ timeout: COLD_ROUTE_TIMEOUT_MS })
  await expect(allow).toBeHidden()
}

/** Goes there from the address bar; where the tab ended up. */
async function visit(page: Page, url: string): Promise<string> {
  await page.goto('about:blank')
  await page.goto(url).catch(() => undefined)
  return page.url()
}

/** Asks for the page in a tab of its own and expects the browser to refuse it. */
async function expectRefused(context: BrowserContext, url: string): Promise<void> {
  const page = await context.newPage()
  await expect(page.goto(url)).rejects.toThrow('ERR_BLOCKED_BY_CLIENT')
  await page.close()
}

/** Reads the list again, and waits for what the options page then says. */
async function refresh(options: Page, says: string | RegExp): Promise<void> {
  await options.getByRole('button', { name: 'Refresh now' }).click()
  await expect(options.getByText(says)).toBeVisible()
}

/** Ends the service worker, as the browser does when it is idle. */
async function stopWorker(context: BrowserContext, page: Page): Promise<void> {
  const devtools = await context.newCDPSession(page)
  await devtools.send('ServiceWorker.enable')
  const stopped = new Promise<void>((resolve) => {
    devtools.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      if (versions.some(({ runningStatus }) => runningStatus === 'stopped')) resolve()
    })
  })
  await devtools.send('ServiceWorker.stopAllWorkers')
  await stopped
  await devtools.detach()
}

interface ExtensionPage {
  readonly chrome: {
    readonly storage: {
      readonly local: {
        get(key: string): Promise<Record<string, unknown>>
        set(items: object): Promise<void>
      }
    }
  }
}

/** Writes over what the extension keeps. */
async function store(options: Page, items: object): Promise<void> {
  await options.evaluate(async (parts) => {
    await (globalThis as unknown as ExtensionPage).chrome.storage.local.set(parts)
  }, items)
}

async function storedList(options: Page): Promise<BlockedSites> {
  const { list } = await options.evaluate(() =>
    (globalThis as unknown as ExtensionPage).chrome.storage.local.get('list'),
  )
  return list as BlockedSites
}

const DRAFT = 'Typed and not sent'

/** Opens SITE in a tab of its own and types into it. */
async function openWithDraft(context: BrowserContext): Promise<Page> {
  const tab = await context.newPage()
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)
  await tab.evaluate(() => document.body.append(document.createElement('textarea')))
  await tab.getByRole('textbox').pressSequentially(DRAFT)
  return tab
}

async function expectDraft(tab: Page): Promise<void> {
  expect(new URL(tab.url()).hostname).toBe(SITE)
  await expect(tab.getByRole('textbox')).toHaveValue(DRAFT)
}

/** When the extension last had an answer from Cybond, or none in time. */
async function lastCheckAt(options: Page): Promise<number> {
  const { lastCheck } = await options.evaluate(() =>
    (globalThis as unknown as ExtensionPage).chrome.storage.local.get('lastCheck'),
  )
  return (lastCheck as { readonly at: number }).at
}

/** Has every window the extension knows end a minute ago, as after a day without a worker. */
async function endStoredWindows(options: Page): Promise<void> {
  const list = await storedList(options)
  const end = new Date(Date.now() - MINUTE_MS).toISOString()
  await store(options, {
    list: { ...list, windows: list.windows.map((window) => ({ ...window, end })) },
    lastCheck: { at: Date.now() - DAY_MS, problem: null },
  })
}

test('blocks the listed sites, opens one for its event and closes it at the end', async ({
  extension: { context, network, userId, options, errors },
  baseURL,
}) => {
  await expect(options.getByRole('listitem')).toHaveCount(2)
  const tab = await context.newPage()

  expect(await visit(tab, `http://${SITE}/watch?private=1`)).toBe(BLOCKED_PAGE)
  await expect(tab.getByRole('heading', { name: `${SITE} is blocked` })).toBeVisible()
  await expect(tab.getByRole('link', { name: `Open ${SITE}` })).toBeHidden()
  expect(await tab.content()).not.toContain('private')
  expect(await visit(tab, `http://sub.${SITE}/`)).toBe(BLOCKED_PAGE)
  await expectRefused(context, `http://${PLAIN_SITE}/`)
  await expectRefused(context, `http://sub.${PLAIN_SITE}/`)
  expect(await visit(tab, `http://${FREE_SITE}/`)).toBe(`http://${FREE_SITE}/`)
  expect(await visit(tab, `${baseURL}/privacy`)).toBe(`${baseURL}/privacy`)

  await visit(tab, `http://${SITE}/`)
  const end = Date.now() + TO_EDGE_MS
  await seedTimedEvent(userId, TITLE, new Date(Date.now() - MINUTE_MS), new Date(end))
  await refresh(options, /^Open until/)
  // The page that was already there follows.
  await expect(tab.getByRole('heading', { name: `${SITE} is open` })).toBeVisible()
  await expect(tab.getByRole('link', { name: `Open ${SITE}` })).toHaveAttribute(
    'href',
    `https://${SITE}/`,
  )
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)
  await expectRefused(context, `http://${PLAIN_SITE}/`)
  const left = await openWithDraft(context)

  // The end comes from what is stored: Cybond is out of reach by then.
  network.setApp('down')
  await expect
    .poll(() => visit(tab, `http://${SITE}/`), { timeout: EDGE_TIMEOUT_MS })
    .toBe(BLOCKED_PAGE)
  expect(Date.now()).toBeGreaterThanOrEqual(end)
  // The tab left open follows once the check has failed.
  await expect.poll(() => left.url()).toBe(BLOCKED_PAGE)
  expect(errors.filter((error) => !error.includes('ERR_EMPTY_RESPONSE'))).toEqual([])
})

test('stays blocked without Cybond, with a pause that ends on its own', async ({
  extension: { context, network, options },
}) => {
  const tab = await context.newPage()
  network.setApp('down')
  await refresh(options, /^Cybond could not be reached/)
  await expect(options.getByText(/^Last checked \d/)).toBeVisible()

  expect(await visit(tab, `http://${SITE}/`)).toBe(BLOCKED_PAGE)
  await expect(tab.getByText(/^Cybond could not be reached/)).toBeVisible()
  await expect(tab.getByText(/^Last checked \d/)).toBeVisible()
  await tab.getByRole('button', { name: 'Pause for 15 minutes' }).click()
  await expect(tab.getByText(/^All blocking is paused until/)).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)
  expect(await visit(tab, `http://${PLAIN_SITE}/`)).toBe(`http://${PLAIN_SITE}/`)

  await stopWorker(context, options)
  await options.reload()
  await expect(options.getByText(/^All blocking is paused until/)).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)

  // The last of the 15 minutes: only the stored end is brought nearer.
  const end = Date.now() + TO_EDGE_MS
  await store(options, { pausedUntil: end })
  await options.reload()
  await expect(options.getByText(/^All blocking is paused until/)).toBeVisible()
  await expect
    .poll(() => visit(tab, `http://${SITE}/`), { timeout: EDGE_TIMEOUT_MS })
    .toBe(BLOCKED_PAGE)
  expect(Date.now()).toBeGreaterThanOrEqual(end)
  await expect(tab.getByRole('button', { name: 'Pause for 15 minutes' })).toBeVisible()
})

test('acts on what is stored without Cybond: a tab left open, and a list it cannot read', async ({
  extension: { context, network, userId, options },
}) => {
  const tab = await context.newPage()
  const start = new Date(Date.now() - 2 * MINUTE_MS)
  await seedTimedEvent(userId, TITLE, start, new Date(Date.now() + HOUR_MS))
  await refresh(options, /^Open until/)
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)

  // The window ended while no worker ran, so the browser's rules still let the site load.
  network.setApp('down')
  await stopWorker(context, options)
  await endStoredWindows(options)
  await refresh(options, /^Cybond could not be reached/)
  await expect.poll(() => tab.url()).toBe(BLOCKED_PAGE)

  await store(options, {
    list: { rules: 'none' },
    lastCheck: { at: Date.now(), problem: null },
  })
  await expect(options.getByText(/^The stored list cannot be read/)).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(BLOCKED_PAGE)
  await expectRefused(context, `http://${PLAIN_SITE}/`)
  await expect(tab.getByRole('heading', { name: 'This site is blocked' })).toBeVisible()
  await tab.getByRole('button', { name: 'Pause for 15 minutes' }).click()
  await expect(tab.getByRole('heading', { name: 'Blocking is paused' })).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)
  expect(await visit(tab, `http://${PLAIN_SITE}/`)).toBe(`http://${PLAIN_SITE}/`)

  await store(options, { pausedUntil: Date.now() })
  await expect(options.getByRole('button', { name: 'Pause for 15 minutes' })).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(BLOCKED_PAGE)
  await expectRefused(context, `http://${PLAIN_SITE}/`)
})

test('keeps an open tab, and what is typed in it, when another event follows the last one read', async ({
  extension: { context, userId, options },
}) => {
  const end = new Date(Date.now() + TO_EDGE_MS)
  await seedTimedEvent(userId, TITLE, new Date(Date.now() - MINUTE_MS), end)
  await refresh(options, /^Open until/)
  const tab = await openWithDraft(context)
  await seedTimedEvent(userId, TITLE, end, new Date(end.getTime() + HOUR_MS))

  await expect
    .poll(() => lastCheckAt(options), { timeout: EDGE_TIMEOUT_MS })
    .toBeGreaterThanOrEqual(end.getTime())
  await expect(options.getByText(/^Open until/)).toBeVisible()
  await expectDraft(tab)
})

test('keeps an open tab when every event it has read is over and one is on', async ({
  extension: { context, userId, options },
}) => {
  await seedTimedEvent(
    userId,
    TITLE,
    new Date(Date.now() - 2 * MINUTE_MS),
    new Date(Date.now() + HOUR_MS),
  )
  await refresh(options, /^Open until/)
  const tab = await openWithDraft(context)
  await stopWorker(context, options)
  await endStoredWindows(options)
  await expect(options.getByText(/^Open until/)).toBeHidden()
  await expectDraft(tab)

  // A change of address is what a tab brought back tells too.
  const before = Date.now()
  await tab.evaluate(() => history.pushState(null, '', '/next'))
  await expect.poll(() => lastCheckAt(options)).toBeGreaterThanOrEqual(before)
  await expect(options.getByText(/^Open until/)).toBeVisible()
  await expectDraft(tab)
})

test('asks a tab once when the person chooses to stay on its page', async ({
  extension: { context, network, userId, options },
}) => {
  await seedTimedEvent(
    userId,
    TITLE,
    new Date(Date.now() - 2 * MINUTE_MS),
    new Date(Date.now() + HOUR_MS),
  )
  await refresh(options, /^Open until/)
  const tab = await openWithDraft(context)
  await tab.evaluate(() => addEventListener('beforeunload', (event) => event.preventDefault()))
  let asked = 0
  let leave = false
  tab.on('dialog', async (dialog) => {
    asked += 1
    // A question left open holds up nothing else.
    await expect(options.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
    await (leave ? dialog.accept() : dialog.dismiss())
  })
  const checkAgain = async (): Promise<void> => {
    const before = Date.now()
    await options.getByRole('button', { name: 'Refresh now' }).click()
    await expect.poll(() => lastCheckAt(options)).toBeGreaterThanOrEqual(before)
    await expect(options.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
  }

  network.setApp('down')
  await endStoredWindows(options)
  await checkAgain()
  await expect.poll(() => asked).toBe(1)
  await checkAgain()
  await stopWorker(context, options)
  await checkAgain()
  // Another tab that is sent on shows that the round is over.
  const other = await context.newPage()
  expect(await visit(other, `http://${SITE}/`)).toBe(BLOCKED_PAGE)
  await checkAgain()
  expect(asked).toBe(1)
  await expectDraft(tab)

  leave = true
  await tab.evaluate(() => history.pushState(null, '', '/next'))
  await expect.poll(() => tab.url()).toBe(BLOCKED_PAGE)
  expect(asked).toBe(2)
})

test('keeps the list and offers the pause whatever Cybond answers, until signed out', async ({
  extension: { context, network, userId, options },
}) => {
  const tab = await context.newPage()
  const expectHeld = async (): Promise<void> => {
    expect(await visit(tab, `http://${SITE}/`)).toBe(BLOCKED_PAGE)
    await expect(tab.getByRole('button', { name: 'Pause for 15 minutes' })).toBeVisible()
  }
  network.setApp(HTTP_TOO_MANY)
  await refresh(options, /^Cybond is busy/)
  await expectHeld()
  network.setApp(HTTP_UNAVAILABLE)
  await refresh(options, /^Cybond had a fault/)
  await expectHeld()

  network.setApp('up')
  await setAccountPlan(userId, null)
  await refresh(options, /^Your Cybond plan is not active/)
  await expectHeld()
  await setAccountPlan(userId, 'pro')
  await refresh(options, 'The list is up to date.')
  await visit(tab, `http://${SITE}/`)
  await expect(tab.getByRole('button', { name: 'Check again' })).toBeVisible()
  await expect(tab.getByRole('button', { name: 'Pause for 15 minutes' })).toBeHidden()

  await endConnectionsOf(userId)
  await refresh(options, 'Signed out by Cybond')
  await expect(options.getByRole('button', { name: 'Sign in again' })).toBeVisible()
  await expectHeld()

  await options.getByRole('button', { name: 'Sign out' }).click()
  await expect(options.getByText('Not signed in: nothing is blocked')).toBeVisible()
  expect(await visit(tab, `http://${SITE}/`)).toBe(`http://${SITE}/`)
  expect(await visit(tab, `http://${PLAIN_SITE}/`)).toBe(`http://${PLAIN_SITE}/`)
})

test('both pages have no axe violations, 44px targets and no sideways scroll', async ({
  extension: { context, network, options, errors },
}) => {
  const blocked = await context.newPage()
  network.setApp(HTTP_UNAVAILABLE)
  await refresh(options, /^Cybond had a fault/)
  await blocked.goto(BLOCKED_PAGE)
  await expect(blocked.getByRole('button', { name: 'Pause for 15 minutes' })).toBeVisible()
  for (const page of [options, blocked]) {
    // The pages refuse an inline script, so axe comes in from outside them.
    await page.evaluate(await readFile(AXE_SOURCE, 'utf8'))
    for (const colorScheme of THEMES) {
      await page.emulateMedia({ colorScheme })
      for (const viewport of WIDTHS) {
        await page.setViewportSize(viewport)
        expect(await axeViolations(page)).toEqual([])
        const targets = await page.locator('button:visible, a:visible').evaluateAll((nodes) =>
          nodes.map((node) => {
            const { width, height } = node.getBoundingClientRect()
            return { name: node.textContent, width, height }
          }),
        )
        expect(targets.length).toBeGreaterThan(0)
        expect(
          targets.filter(({ width, height }) => Math.min(width, height) < MIN_TARGET_PX),
        ).toEqual([])
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        )
        expect(overflow).toBe(0)
      }
    }
  }
  expect(errors).toEqual([])
})
