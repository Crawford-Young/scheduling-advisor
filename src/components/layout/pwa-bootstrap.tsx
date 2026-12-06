'use client'

import * as React from 'react'
import { listenForInstallPrompt } from '@/lib/install-prompt'
import { reportError } from '@/lib/report-error'

/** Push only: see the header of `public/sw.js`. */
const SERVICE_WORKER_URL = '/sw.js'

/**
 * App-shell half of the installable app (cybond-specs#5). Renders nothing. It
 * starts catching the browser's install prompt, which fires once per page load
 * and usually before Settings mounts, and registers the push service worker.
 * Registration is production-only (a dev worker would outlive the dev server)
 * and needs a secure context, as service workers do. `updateViaCache: 'none'`
 * makes the browser check `sw.js` itself on every navigation, so a deploy
 * replaces the worker without waiting on the HTTP cache. Registering twice is
 * a no-op, so StrictMode's replayed effect is harmless.
 */
export function PwaBootstrap(): null {
  React.useEffect(() => {
    listenForInstallPrompt()
    if (process.env.NODE_ENV !== 'production') return
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return
    navigator.serviceWorker
      .register(SERVICE_WORKER_URL, { scope: '/', updateViaCache: 'none' })
      .catch(reportError)
  }, [])

  return null
}
