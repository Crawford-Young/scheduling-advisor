/**
 * What Settings offers for installing Cybond (cybond-specs#5), as an external
 * store for `useSyncExternalStore`:
 * - `prompt`: the browser fired `beforeinstallprompt` (Chrome, Edge, Android),
 *   so an Install button can show its own install dialog.
 * - `ios`: iOS has no install prompt; the user adds it from the Share sheet.
 * - `hidden`: already installed, running as the installed app, or a browser
 *   that offers neither.
 *
 * `beforeinstallprompt` fires once per page load, often before Settings
 * mounts, so the app shell starts listening (`PwaBootstrap`) and the store
 * keeps the event until Settings uses it.
 */
export type InstallMode = 'hidden' | 'prompt' | 'ios'

/** Chromium's `beforeinstallprompt` event; not in TypeScript's DOM lib. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>
}

/** iPadOS asks for the desktop site by default, so an iPad reads as a touch-screen Mac. */
const IPAD_MIN_TOUCH_POINTS = 2

let listening = false
let deferredPrompt: BeforeInstallPromptEvent | null = null
let installed = false
const subscribers = new Set<() => void>()

function notify(): void {
  for (const onChange of subscribers) onChange()
}

function handleInstallPrompt(event: Event): void {
  // Keeps the browser's own install banner away; Settings offers the prompt.
  event.preventDefault()
  deferredPrompt = event as BeforeInstallPromptEvent
  notify()
}

function handleInstalled(): void {
  installed = true
  deferredPrompt = null
  notify()
}

/** Starts catching the install prompt. Safe to call any number of times. */
export function listenForInstallPrompt(): void {
  if (listening) return
  listening = true
  window.addEventListener('beforeinstallprompt', handleInstallPrompt)
  window.addEventListener('appinstalled', handleInstalled)
}

export function subscribeInstallMode(onChange: () => void): () => void {
  listenForInstallPrompt()
  subscribers.add(onChange)
  return () => {
    subscribers.delete(onChange)
  }
}

function isStandalone(): boolean {
  // `navigator.standalone` is Safari's own flag for a home-screen launch.
  const nav = navigator as Navigator & { readonly standalone?: boolean }
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true
}

function isIos(): boolean {
  const ua = navigator.userAgent
  return (
    /iPhone|iPad|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints >= IPAD_MIN_TOUCH_POINTS)
  )
}

export function getInstallMode(): InstallMode {
  if (installed || isStandalone()) return 'hidden'
  if (deferredPrompt) return 'prompt'
  return isIos() ? 'ios' : 'hidden'
}

export function getServerInstallMode(): InstallMode {
  return 'hidden'
}

/** Shows the browser's install dialog. Its event can be used only once. */
export async function promptInstall(): Promise<void> {
  const event = deferredPrompt
  if (!event) return
  deferredPrompt = null
  notify()
  await event.prompt()
  const { outcome } = await event.userChoice
  if (outcome === 'accepted') {
    installed = true
    notify()
  }
}
