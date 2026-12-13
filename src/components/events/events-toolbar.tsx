'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import {
  MAX_EVENTS_SEARCH_LENGTH,
  eventsViewHref,
  type EventTypeFilter,
  type EventsView,
  type TrackingFilter,
} from '@/lib/events-view'

const SEARCH_DEBOUNCE_MS = 300
const CONTROL_HEIGHT_CLASS = 'h-11'

const TYPE_OPTIONS: readonly { readonly value: EventTypeFilter; readonly label: string }[] = [
  { value: 'all', label: 'All types' },
  { value: 'repeating', label: 'Repeating' },
  { value: 'one-off', label: 'One-off' },
]

const TRACKING_OPTIONS: readonly { readonly value: TrackingFilter; readonly label: string }[] = [
  { value: 'all', label: 'Any tracking' },
  { value: 'tracked', label: 'Tracked' },
  { value: 'untracked', label: 'Not tracked' },
]

/** The search the URL would carry for what is typed (same trim and cap as the parser). */
function toSearch(text: string): string {
  return text.trim().slice(0, MAX_EVENTS_SEARCH_LENGTH)
}

export interface EventsToolbarProps {
  /** The view the URL holds (server-parsed). */
  readonly view: EventsView
}

/**
 * Search plus the Type and Tracking filters of the Events list. Every change
 * replaces the URL inside a transition (the page re-renders on the server),
 * keeping the rest of the view, an open Past included; the search waits for
 * typing to pause.
 */
export function EventsToolbar({ view }: EventsToolbarProps): React.JSX.Element {
  const router = useRouter()
  const [text, setText] = React.useState(view.q)
  const [seenQ, setSeenQ] = React.useState(view.q)
  const [sentQ, setSentQ] = React.useState(view.q)

  // A search changed elsewhere (Clear filters, Back) replaces the box; the
  // echo of this box's own search does not, so typing on is never clobbered.
  if (view.q !== seenQ) {
    setSeenQ(view.q)
    if (view.q !== sentQ) setText(view.q)
  }

  const navigate = React.useCallback(
    (patch: Partial<EventsView>): void => {
      React.startTransition(() => {
        router.replace(eventsViewHref({ ...view, ...patch }), { scroll: false })
      })
    },
    [router, view],
  )

  React.useEffect(() => {
    const q = toSearch(text)
    if (q === view.q) return undefined
    const timer = setTimeout(() => {
      setSentQ(q)
      navigate({ q })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text, view.q, navigate])

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        type="search"
        aria-label="Search events"
        placeholder="Search events"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className={`${CONTROL_HEIGHT_CLASS} w-full sm:w-auto sm:flex-1`}
      />
      <Select
        value={view.type}
        onValueChange={(type) => navigate({ type: type as EventTypeFilter })}
      >
        <SelectTrigger
          aria-label="Type"
          className={`${CONTROL_HEIGHT_CLASS} flex-1 sm:w-36 sm:flex-none`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TYPE_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={view.tracking}
        onValueChange={(tracking) => navigate({ tracking: tracking as TrackingFilter })}
      >
        <SelectTrigger
          aria-label="Tracking"
          className={`${CONTROL_HEIGHT_CLASS} flex-1 sm:w-40 sm:flex-none`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TRACKING_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
