import type { ChromeApi } from './chrome-api'
import type { Replies, Request, Snapshot } from './messages'

// What the two pages share. They ask the service worker for everything and
// only draw: no token, no storage read and no request to Cybond is in them.

export async function ask<Asked extends Request>(
  chrome: ChromeApi,
  request: Asked,
): Promise<Replies[Asked]> {
  return (await chrome.runtime.sendMessage(request)) as Replies[Asked]
}

/** An element of the page's own HTML. */
export const byId = (id: string): HTMLElement => document.getElementById(id)!

/** Shows `text` in an element, or hides it when there is none. */
export function say(element: HTMLElement, text: string): void {
  element.hidden = text === ''
  // The same words written again would be read out again.
  if (element.textContent !== text) element.textContent = text
}

const BUSY = 'aria-disabled'

/** Runs `act` on a click, one at a time. The button keeps the focus meanwhile. */
export function onClick(button: HTMLElement, act: () => Promise<void>): void {
  button.addEventListener('click', async () => {
    if (button.hasAttribute(BUSY)) return
    button.setAttribute(BUSY, 'true')
    try {
      await act()
    } finally {
      button.removeAttribute(BUSY)
    }
  })
}

/** The longest wait a timer takes; asked for more, it fires at once. */
const MAX_DELAY_MS = 2_147_483_647

/**
 * Draws now, and whenever a snapshot goes out of date: something was stored,
 * a window or a pause began or ended, or the tab is shown again.
 */
export function follow(chrome: ChromeApi, draw: (snapshot: Snapshot) => void): () => Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const redraw = async (): Promise<void> => {
    const snapshot = await ask(chrome, 'snapshot')
    clearTimeout(timer)
    if (snapshot.changesAt !== null) {
      timer = setTimeout(redraw, Math.min(snapshot.changesAt - Date.now(), MAX_DELAY_MS))
    }
    draw(snapshot)
  }
  chrome.storage.onChanged.addListener(redraw)
  document.addEventListener('visibilitychange', redraw)
  void redraw()
  return redraw
}
