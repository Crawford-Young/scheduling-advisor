// Cybond service worker (cybond-specs#5): push notifications only.
//
// No fetch handler and no caching, on purpose: every request goes to the
// network exactly as without a worker, so a deploy can never be masked by a
// stale cache. Registered from the app shell by PwaBootstrap
// (src/components/layout/pwa-bootstrap.tsx). Unit-tested by running this file
// against a fake worker scope in tests/unit/sw.test.ts.

const FALLBACK_TITLE = 'Cybond'
const FALLBACK_PATH = '/calendar'
const ICON = '/icons/icon-192.png'

/** A same-origin absolute URL for `value`, or the calendar: a click never leaves the site. */
function safeUrl(value) {
  const fallback = new URL(FALLBACK_PATH, self.location.origin).href
  if (typeof value !== 'string') return fallback
  try {
    const url = new URL(value, self.location.origin)
    return url.origin === self.location.origin ? url.href : fallback
  } catch {
    return fallback
  }
}

/** The push payload `{ title, body, url, tag }`, or an empty object when it is missing or not JSON. */
function readPayload(data) {
  if (!data) return {}
  try {
    const payload = data.json()
    return payload && typeof payload === 'object' ? payload : {}
  } catch {
    return {}
  }
}

/**
 * A tagged notification takes the place of the older one with its tag, and still
 * alerts: a reminder sent again for a moved session is news. No tag, no
 * renotify: the browser throws on that pair, and then nothing would show.
 */
function replacing(tag) {
  return typeof tag === 'string' && tag !== '' ? { tag, renotify: true } : {}
}

self.addEventListener('push', (event) => {
  const payload = readPayload(event.data)
  const title = typeof payload.title === 'string' ? payload.title : FALLBACK_TITLE
  const body = typeof payload.body === 'string' ? payload.body : ''
  // A push subscribed with userVisibleOnly must always show something.
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: ICON,
      data: { url: safeUrl(payload.url) },
      ...replacing(payload.tag),
    }),
  )
})

async function openOrFocus(url) {
  // Controlled windows only, so navigate() is allowed on them.
  const windows = await self.clients.matchAll({ type: 'window' })
  const there = windows.find((client) => client.url === url)
  if (there) return there.focus()
  const open = windows[0]
  if (open) {
    // Focus first, while the click still counts as a user gesture.
    await open.focus()
    return open.navigate(url)
  }
  return self.clients.openWindow(url)
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data
  event.waitUntil(openOrFocus(safeUrl(data && data.url)))
})
