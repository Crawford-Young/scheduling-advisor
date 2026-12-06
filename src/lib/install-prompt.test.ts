import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type InstallPromptModule = typeof import('./install-prompt')

const DESKTOP_CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
// iPadOS Safari asks for the desktop site by default, so it reads as a Mac.
const IPAD_DESKTOP_MODE =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
const IPAD_TOUCH_POINTS = 5

let store: InstallPromptModule

function setNavigator(name: string, value: unknown): void {
  Object.defineProperty(navigator, name, { value, configurable: true })
}

function standaloneDisplay(matches: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({ matches: matches && query === '(display-mode: standalone)' }) as MediaQueryList,
  )
}

interface FakePromptEvent extends Event {
  readonly prompt: ReturnType<typeof vi.fn>
}

function fireInstallPrompt(outcome: 'accepted' | 'dismissed' = 'accepted'): FakePromptEvent {
  const event = new Event('beforeinstallprompt', { cancelable: true }) as FakePromptEvent
  Object.assign(event, {
    prompt: vi.fn(async () => undefined),
    userChoice: Promise.resolve({ outcome, platform: 'web' }),
  })
  window.dispatchEvent(event)
  return event
}

beforeEach(async () => {
  vi.resetModules()
  store = await import('./install-prompt')
  setNavigator('userAgent', DESKTOP_CHROME)
  setNavigator('maxTouchPoints', 0)
  setNavigator('standalone', undefined)
  standaloneDisplay(false)
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const name of ['userAgent', 'maxTouchPoints', 'standalone']) {
    Reflect.deleteProperty(navigator, name)
  }
})

describe('install prompt store', () => {
  it('renders hidden on the server and during hydration', () => {
    expect(store.getServerInstallMode()).toBe('hidden')
  })

  it('is hidden in a browser that offers no install prompt and is not iOS', () => {
    store.listenForInstallPrompt()
    expect(store.getInstallMode()).toBe('hidden')
  })

  it("offers the browser's own prompt once it fires, keeping the browser's banner away", () => {
    const onChange = vi.fn()
    store.subscribeInstallMode(onChange)
    const event = fireInstallPrompt()
    expect(event.defaultPrevented).toBe(true)
    expect(store.getInstallMode()).toBe('prompt')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('listens only once, however many times it is started', () => {
    const onChange = vi.fn()
    store.listenForInstallPrompt()
    store.subscribeInstallMode(onChange)
    store.listenForInstallPrompt()
    fireInstallPrompt()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('stops telling a subscriber once it unsubscribes', () => {
    const onChange = vi.fn()
    const unsubscribe = store.subscribeInstallMode(onChange)
    unsubscribe()
    fireInstallPrompt()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('gives iPhone the Share-sheet steps, since iOS has no install prompt', () => {
    setNavigator('userAgent', IPHONE)
    expect(store.getInstallMode()).toBe('ios')
  })

  it('treats an iPad asking for the desktop site as iOS', () => {
    setNavigator('userAgent', IPAD_DESKTOP_MODE)
    setNavigator('maxTouchPoints', IPAD_TOUCH_POINTS)
    expect(store.getInstallMode()).toBe('ios')
  })

  it('does not treat a Mac as iOS', () => {
    setNavigator('userAgent', IPAD_DESKTOP_MODE)
    expect(store.getInstallMode()).toBe('hidden')
  })

  it('is hidden when already running as the installed app', () => {
    store.listenForInstallPrompt()
    fireInstallPrompt()
    standaloneDisplay(true)
    expect(store.getInstallMode()).toBe('hidden')
  })

  it('is hidden on an iPhone that opened it from the home screen', () => {
    setNavigator('userAgent', IPHONE)
    setNavigator('standalone', true)
    expect(store.getInstallMode()).toBe('hidden')
  })

  it('is hidden once the app has been installed', () => {
    const onChange = vi.fn()
    store.subscribeInstallMode(onChange)
    fireInstallPrompt()
    window.dispatchEvent(new Event('appinstalled'))
    expect(store.getInstallMode()).toBe('hidden')
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it("shows the browser's prompt, which can only be used once", async () => {
    const onChange = vi.fn()
    store.subscribeInstallMode(onChange)
    const event = fireInstallPrompt('dismissed')
    await store.promptInstall()
    expect(event.prompt).toHaveBeenCalledTimes(1)
    expect(store.getInstallMode()).toBe('hidden')
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('offers it again if the browser fires a fresh prompt after a dismissal', async () => {
    store.listenForInstallPrompt()
    fireInstallPrompt('dismissed')
    await store.promptInstall()
    fireInstallPrompt()
    expect(store.getInstallMode()).toBe('prompt')
  })

  it('stays hidden after the user accepts, even on a device that would show the steps', async () => {
    setNavigator('userAgent', IPHONE)
    store.listenForInstallPrompt()
    fireInstallPrompt('accepted')
    await store.promptInstall()
    expect(store.getInstallMode()).toBe('hidden')
  })

  it('does nothing when there is no prompt to show', async () => {
    await expect(store.promptInstall()).resolves.toBeUndefined()
  })
})
