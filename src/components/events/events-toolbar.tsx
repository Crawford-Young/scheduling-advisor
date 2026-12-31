'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import {
  MAX_EVENTS_SEARCH_LENGTH,
  type EventSort,
  type EventTypeFilter,
  type EventsView,
  type TrackingFilter,
} from '@/lib/events-view'
import { latestView, replaceView, useViewLanded } from './sent-view'

const SEARCH_DEBOUNCE_MS = 300
// Past this a sent search the URL never echoed counts as failed, so the same text can go again.
const PENDING_TTL_MS = 30_000
const CONTROL_HEIGHT_CLASS = 'h-11'

const TYPE_OPTIONS: readonly { readonly value: EventTypeFilter; readonly label: string }[] = [
  { value: 'all', label: 'All events' },
  { value: 'repeating', label: 'Recurring' },
  { value: 'one-off', label: 'One-off' },
  { value: 'past', label: 'Past' },
]

const TRACKING_OPTIONS: readonly { readonly value: TrackingFilter; readonly label: string }[] = [
  { value: 'all', label: 'Any tracking' },
  { value: 'tracked', label: 'Tracked' },
  { value: 'untracked', label: 'Not tracked' },
]

const SORT_OPTIONS: readonly { readonly value: EventSort; readonly label: string }[] = [
  { value: 'date', label: 'Date' },
  { value: 'name', label: 'Name' },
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
 * Search, the Type and Tracking filters and the Sort of the Events list. Every change
 * replaces the URL inside a transition (the page re-renders on the server),
 * keeping the rest of the view, an open Past included; the search waits for
 * typing to pause.
 */
export function EventsToolbar({ view }: EventsToolbarProps): React.JSX.Element {
  const router = useRouter()
  useViewLanded(view)
  const [text, setText] = React.useState(view.q)
  const [seenQ, setSeenQ] = React.useState(view.q)
  // The searches this box sent that the URL has not echoed back yet, oldest first.
  const [pending, setPending] = React.useState<readonly string[]>([])

  // A search changed elsewhere (Clear filters, Back) replaces the box. The echo
  // of a search this box sent does not, however late it lands behind a newer
  // one, so typing on is never clobbered.
  if (view.q !== seenQ) {
    setSeenQ(view.q)
    const echoed = pending.indexOf(view.q)
    if (echoed >= 0) {
      setPending(pending.slice(echoed + 1))
    } else {
      setPending([])
      setText(view.q)
    }
  }

  const navigate = React.useCallback(
    (patch: Partial<EventsView>): void => {
      React.startTransition(() => {
        replaceView(router, { ...latestView(view), ...patch })
      })
    },
    [router, view],
  )

  React.useEffect(() => {
    const q = toSearch(text)
    // What the URL holds or is about to: a late echo of an older search must
    // not make the box look unsent and push the same search again.
    if (q === (pending.at(-1) ?? view.q)) return undefined
    const timer = setTimeout(() => {
      setPending((sent) => [...sent, q])
      navigate({ q })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text, view.q, pending, navigate])

  // A navigation that failed never echoes: forget what it sent, or the same text
  // could not be sent again.
  React.useEffect(() => {
    if (pending.length === 0) return undefined
    const timer = setTimeout(() => setPending([]), PENDING_TTL_MS)
    return () => clearTimeout(timer)
  }, [pending])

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
      {/* Phones: a two-column grid, so every value reads in full. From sm it drops out of layout. */}
      <div className="grid w-full grid-cols-2 gap-2 sm:contents">
        <Select
          value={view.type}
          onValueChange={(type) => navigate({ type: type as EventTypeFilter })}
        >
          <SelectTrigger
            aria-label="Type"
            className={`${CONTROL_HEIGHT_CLASS} sm:w-36 sm:flex-none`}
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
            className={`${CONTROL_HEIGHT_CLASS} sm:w-40 sm:flex-none`}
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
        <Select value={view.sort} onValueChange={(sort) => navigate({ sort: sort as EventSort })}>
          <SelectTrigger
            aria-label="Sort"
            className={`${CONTROL_HEIGHT_CLASS} col-span-2 sm:w-32 sm:flex-none`}
          >
            {/* One span, so the trigger's line clamp and spacing treat it as the value. */}
            <span>
              <span className="text-muted-foreground">{'Sort: '}</span>
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
