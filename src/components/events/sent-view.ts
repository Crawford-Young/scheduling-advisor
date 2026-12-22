// The Events view last sent to the router and not yet landed (cybond-specs#53).
// The URL and the server-parsed `view` prop only change once a navigation
// lands, so a change made before that builds on this one instead of dropping it.
import * as React from 'react'
import { eventsViewHref, type EventsView } from '@/lib/events-view'

interface ViewRouter {
  readonly replace: (href: string, options: { readonly scroll: boolean }) => void
}

let sent: EventsView | null = null

/** Replaces the URL with `view`, in place (no scroll of the router's own). */
export function replaceView(router: ViewRouter, view: EventsView, hash = ''): void {
  sent = view
  router.replace(`${eventsViewHref(view)}${hash}`, { scroll: false })
}

/** The view a change builds on: the one on its way, or else the one shown. */
export function latestView(shown: EventsView): EventsView {
  return sent ?? shown
}

/** Drops the sent view: the one shown is the latest again. */
export function forgetSentView(): void {
  sent = null
}

/**
 * Drops the sent view each time a view lands (or the page is left and
 * reopened), and on Back or Forward, which abandons the one on its way.
 */
export function useViewLanded(shown: EventsView): void {
  React.useEffect(forgetSentView, [shown])
  React.useEffect(() => {
    // Its own listener per caller, so one unmounting leaves the others'.
    const travelled = (): void => forgetSentView()
    window.addEventListener('popstate', travelled)
    return () => window.removeEventListener('popstate', travelled)
  }, [])
}
