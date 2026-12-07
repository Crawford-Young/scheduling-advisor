'use client'

import { useEffect } from 'react'

/**
 * Scrolls the section named by the URL hash (`/settings#integrations`) into view.
 * The app scrolls AppShell's <main>, not the document, and the soft navigation
 * from /me or the calendar lands on a freshly mounted page, so the browser's own
 * hash scroll never runs and the link looked like it just opened Settings.
 */
export function ScrollToHash(): null {
  useEffect(() => {
    const scroll = (): void => {
      const id = decodeURIComponent(window.location.hash.slice(1))
      if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' })
    }
    scroll()
    window.addEventListener('hashchange', scroll)
    return () => window.removeEventListener('hashchange', scroll)
  }, [])
  return null
}
