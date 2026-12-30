import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, expect, type BrowserContext, type Page } from '@playwright/test'
import { build } from '../../../extension/build/bundle.mjs'
import { EXTENSION_ID } from '@/server/oauth/extension-client'
import { chromiumLaunchOptions } from './chromium-launch'
import { E2E_TIMEZONE } from './e2e-config'

// A browser with the built extension in it, and a network it can lose.
//
// The browser's own permission prompt cannot be pressed from a test. A profile
// that once granted access to a site is not asked again, so the profile is
// opened once, marked as having granted it, and opened again: from there
// "Allow access" is pressed as a person would, on the extension as built.

const EXTENSION_URL = `chrome-extension://${EXTENSION_ID}`
const INSTALL_TIMEOUT_MS = 30_000
const HTTP_BAD_GATEWAY = 502

/** What the way to the app does: pass, drop every request, or answer this status. */
export type AppNetwork = 'up' | 'down' | number

export interface TestNetwork {
  readonly proxy: string
  setApp(state: AppNetwork): void
  close(): Promise<void>
}

/**
 * The browser's proxy. It passes the app's origin on, answers every `.example`
 * host with a page naming it, and refuses the rest, so nothing leaves the machine.
 */
export async function startNetwork(appOrigin: string): Promise<TestNetwork> {
  const app = new URL(appOrigin)
  const sockets = new Set<net.Socket>()
  let state: AppNetwork = 'up'

  function passOn(request: IncomingMessage, response: ServerResponse, url: URL): void {
    const onward = http.request(
      {
        host: app.hostname,
        port: app.port,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? HTTP_BAD_GATEWAY, answer.headers)
        answer.pipe(response)
      },
    )
    onward.on('error', () => response.destroy())
    request.pipe(onward)
  }

  const server = http.createServer((request, response) => {
    const url = new URL(request.url!)
    if (url.origin === app.origin) {
      if (state === 'up') passOn(request, response, url)
      else if (state === 'down') request.socket.destroy()
      else response.writeHead(state).end()
    } else if (url.hostname.endsWith('.example')) {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Site ${url.hostname}</title><h1>${url.hostname}</h1>`)
    } else request.socket.destroy()
  })
  // The dev server's own websocket comes as a tunnel; no other one is opened.
  server.on('connect', (request, socket) => {
    if (request.url !== app.host || state !== 'up') return void socket.destroy()
    const onward = net.connect(Number(app.port), app.hostname, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      onward.pipe(socket).pipe(onward)
    })
    sockets.add(onward)
    onward.on('error', () => socket.destroy())
    socket.on('error', () => onward.destroy())
  })
  server.on('connection', (socket) => sockets.add(socket))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    proxy: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    setApp: (next) => {
      state = next
    },
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}

export interface ExtensionBrowserOptions {
  readonly appOrigin: string
  /** The site whose "Allow access" the browser grants without its prompt. */
  readonly grantable: string
  readonly network: TestNetwork
  /** A folder of the test's own, for the extension and the profile. */
  readonly folder: string
}

interface StoredPreferences {
  readonly extensions: { readonly settings: Record<string, Record<string, unknown>> }
}

/** Marks access to `site` and what is under it as granted before, then taken back. */
async function rememberGrant(profile: string, site: string): Promise<void> {
  const file = path.join(profile, 'Default', 'Preferences')
  const preferences = JSON.parse(await readFile(file, 'utf8')) as StoredPreferences
  preferences.extensions.settings[EXTENSION_ID]!.runtime_granted_permissions = {
    api: [],
    explicit_host: [`*://*.${site}/*`],
    manifest_permissions: [],
    scriptable_host: [],
  }
  await writeFile(file, JSON.stringify(preferences))
}

/** The options page, which the extension opens by itself as it is installed. */
async function optionsPage(context: BrowserContext): Promise<Page> {
  const find = (): Page | undefined =>
    context.pages().find((page) => page.url() === extensionPage('options.html'))
  await expect.poll(() => find() !== undefined, { timeout: INSTALL_TIMEOUT_MS }).toBe(true)
  return find()!
}

export interface ExtensionBrowser {
  readonly context: BrowserContext
  readonly options: Page
}

/** Chromium with the extension as `build.mjs --origin=<app>` builds it. */
export async function openExtensionBrowser({
  appOrigin,
  grantable,
  network,
  folder,
}: ExtensionBrowserOptions): Promise<ExtensionBrowser> {
  await build([`--origin=${appOrigin}`], folder, () => undefined)
  const extension = path.join(folder, 'local')
  const profile = await mkdtemp(path.join(folder, 'profile-'))
  const open = (): Promise<BrowserContext> =>
    chromium.launchPersistentContext(profile, {
      // The full browser: the headless shell has no extensions.
      channel: 'chromium',
      ...chromiumLaunchOptions(process.env),
      baseURL: appOrigin,
      timezoneId: E2E_TIMEZONE,
      proxy: { server: network.proxy, bypass: '<-loopback>' },
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    })
  const first = await open()
  await optionsPage(first)
  await first.close()
  await rememberGrant(profile, grantable)
  const context = await open()
  return { context, options: await optionsPage(context) }
}

export const extensionPage = (name: string): string => `${EXTENSION_URL}/${name}`
