'use client'

import { useEffect } from 'react'

/**
 * Scrolls the section named by the URL hash (`/settings#integrations`,
 * `/check-in#your-days`) into view.
 * On a soft navigation Next renders `loading.tsx` first; its scroll handler finds
 * no element for the hash, marks the hash handled and drops it, so nothing scrolls
 * once the real page arrives and the link looked like it just opened the page.
 */
export function ScrollToHash(): null {
  useEffect(() => {
    const scroll = (): void => {
      const raw = window.location.hash.slice(1)
      let id = raw
      try {
        id = decodeURIComponent(raw)
      } catch {
        // A malformed fragment (`#%`) is not an id we know; use it as typed.
      }
      // `main` smooths its scrolling (globals.css); a landing jump should not animate.
      if (id) document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
    scroll()
    window.addEventListener('hashchange', scroll)
    return () => window.removeEventListener('hashchange', scroll)
  }, [])
  return null
}
