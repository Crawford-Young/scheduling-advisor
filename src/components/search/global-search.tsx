'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Kbd,
} from '@/lib/ui'
import { globalSearch, searchUsersGlobal } from '@/server/actions/search'
import { noticeThen } from '@/lib/action-error-notice'
import { filterPages, PAGE_INDEX } from '@/lib/search-pages'
import {
  GROUP_RESULT_LIMIT,
  SEARCH_QUERY_MIN_LENGTH,
  type HabitSearchResult,
  type EventSearchResult,
  type ReflectionSearchResult,
} from '@/lib/schemas/search'
import type { UserSearchResult } from '@/server/queries/profile'
import { startShownIn } from '@/lib/all-day-span'
import { browserTimeZone } from '@/lib/profile-hour-window'
import { DEFAULT_EVENTS_VIEW, eventsViewHref } from '@/lib/events-view'
import { weekParamFromDate } from '@/lib/calendar-week-param'
import { requestEventFocus } from '@/components/search/event-focus-request'

const SEARCH_DEBOUNCE_MS = 300
/** True whether one lookup failed or both: what did arrive is still listed. */
export const SEARCH_FAILED_MESSAGE = 'Could not search everything. Try again in a moment.'
// The two parallel server lookups per query (globalSearch + searchUsersGlobal);
// each decrements pendingCount by 1 in its .finally.
const SEARCH_ACTION_COUNT = 2

/** The moment a found event is dated by here; an all-day one keeps its own day. */
function shownStart({ startAt, endAt, allDay }: EventSearchResult): Date | null {
  return startAt === null ? null : startShownIn(browserTimeZone(), { startAt, endAt, allDay })
}

interface GlobalSearchProps {
  readonly username: string | null
}

export function GlobalSearch({ username }: GlobalSearchProps): React.JSX.Element {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  // Bumped on every open→closed transition (never on mount) to give cmdk a fresh
  // store: it keeps the last selected item id after the items unmount, leaving
  // aria-activedescendant on the always-mounted input and list pointing at a node that
  // no longer exists (and the app cannot override that attribute). The remount also
  // drops focus from the input, which is what every close path wants.
  const [closeCount, setCloseCount] = React.useState(0)
  const wasOpenRef = React.useRef(false)
  const [eventResults, setEventResults] = React.useState<readonly EventSearchResult[] | null>(null)
  const [habitResults, setHabitResults] = React.useState<readonly HabitSearchResult[] | null>(null)
  const [reflectionResults, setReflectionResults] = React.useState<
    readonly ReflectionSearchResult[] | null
  >(null)
  const [userResults, setUserResults] = React.useState<readonly UserSearchResult[] | null>(null)
  const [pendingCount, setPendingCount] = React.useState(0)
  const [hasFailed, setHasFailed] = React.useState(false)
  const requestIdRef = React.useRef(0)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const openRef = React.useRef(open)

  const clearResults = React.useCallback((): void => {
    // An answer still on its way belongs to a query that is gone.
    requestIdRef.current += 1
    setEventResults(null)
    setHabitResults(null)
    setReflectionResults(null)
    setUserResults(null)
    setHasFailed(false)
  }, [])

  function closeSearch(): void {
    setOpen(false)
  }

  React.useEffect(() => {
    openRef.current = open
  }, [open])

  // cmdk always says expanded, whatever is passed to it. Its value never
  // changes, so React leaves this one alone; a remount needs it set again.
  React.useLayoutEffect(() => {
    inputRef.current!.setAttribute('aria-expanded', String(open))
  }, [open, closeCount])

  // Tabbing on must not leave the list over the page. Focus going nowhere (the
  // window lost it, or a phone's keyboard was put away) keeps it open.
  function handleBlur(e: React.FocusEvent<HTMLDivElement>): void {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) closeSearch()
  }

  // Ctrl/Cmd+K toggles: focuses the input when closed, closes + blurs when open.
  // Reads `openRef` (kept in sync above) rather than `open` directly so this
  // effect never needs `open` in its deps and only registers the listener once.
  React.useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        if (openRef.current) {
          inputRef.current?.blur()
          closeSearch()
        } else {
          setOpen(true)
          inputRef.current?.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Outside pointerdown closes the dropdown — only wired while open.
  React.useEffect(() => {
    if (!open) return undefined
    function onPointerDown(e: PointerEvent): void {
      if (
        containerRef.current &&
        e.target instanceof Node &&
        !containerRef.current.contains(e.target)
      ) {
        closeSearch()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  // Reset-on-close lives here (keyed on `open` itself) rather than only inside
  // an open-change handler, so EVERY close path — Escape, outside click, item
  // selection, and the global keyboard toggle above — resets query, results,
  // and the request id (stale-cache-on-reopen rule).
  React.useEffect(() => {
    if (!open) {
      // Resetting query/results on close is a prop(open)->state sync, not a value
      // derivable during render — the stale-cache-on-reopen rule requires it fire
      // regardless of which path closed it.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQuery('')
      if (wasOpenRef.current) setCloseCount((n) => n + 1)
      clearResults()
    }
    wasOpenRef.current = open
  }, [open, clearResults])

  React.useEffect(() => {
    const trimmed = query.trim()
    if (!open || trimmed.length < SEARCH_QUERY_MIN_LENGTH) {
      // Clearing stale results when the query drops below the search threshold
      // is a prop(query)->state sync, not derivable during render.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      clearResults()
      return undefined
    }
    const timer = setTimeout(() => {
      const requestId = ++requestIdRef.current
      setPendingCount((count) => count + SEARCH_ACTION_COUNT)
      setHasFailed(false)
      void globalSearch({ query: trimmed })
        .catch(noticeThen(null))
        .then((result) => {
          if (requestIdRef.current !== requestId) return
          const found = result !== null && 'data' in result ? result.data : null
          if (found === null) setHasFailed(true)
          setEventResults(found?.events ?? null)
          setHabitResults(found?.habits ?? null)
          setReflectionResults(found?.reflections ?? null)
        })
        .finally(() => setPendingCount((count) => count - 1))
      void searchUsersGlobal({ query: trimmed })
        .catch(noticeThen(null))
        .then((result) => {
          if (requestIdRef.current !== requestId) return
          const found = result !== null && 'data' in result ? result.data : null
          if (found === null) setHasFailed(true)
          setUserResults(found)
        })
        .finally(() => setPendingCount((count) => count - 1))
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [open, query, clearResults])

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      closeSearch()
      inputRef.current?.blur()
    }
  }

  function navigate(route: string): void {
    closeSearch()
    // Under view transitions, a raw router.push from inside a
    // cmdk select event aborts the View Transition ("InvalidStateError:
    // Transition was aborted because of invalid state") and the navigation is
    // dropped entirely — <Link> navs work because Next wraps them in a React
    // transition internally. Wrapping the push does the same for this
    // programmatic nav. (Live-QA-only failure: unit tests mock the router.)
    React.startTransition(() => router.push(route))
  }

  function openEvent(title: string, start: Date | null): void {
    if (!start) return navigate('/calendar')
    const date = weekParamFromDate(start)
    requestEventFocus({ title, start, date })
    navigate(`/calendar?date=${date}`)
  }

  const pages = filterPages(query, [
    ...PAGE_INDEX,
    ...(username === null
      ? []
      : [{ label: 'My profile', route: `/u/${username}`, keywords: ['profile', 'me', 'account'] }]),
  ])

  return (
    <div ref={containerRef} onBlur={handleBlur} className="relative w-full max-w-md min-w-0">
      <Command
        key={closeCount}
        shouldFilter={false}
        label="Global search"
        className="[&_[cmdk-group-heading]]:text-muted-foreground h-auto w-full flex-col overflow-visible bg-transparent [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-input-wrapper]]:border-b-0 [&_[cmdk-input]]:h-9 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-2 [&_[cmdk-item]_svg]:h-4 [&_[cmdk-item]_svg]:w-4"
      >
        {/* Styled to match the library Input (rounded border border-input bg-background)
            so the field reads as a real input in the bar; the lib CommandInput wrapper's
            own border-b is stripped above — inline it looked like a second topbar line. */}
        <div className="border-input bg-background focus-within:ring-ring relative rounded border focus-within:ring-1">
          <CommandInput
            ref={inputRef}
            value={query}
            onValueChange={setQuery}
            onFocus={() => setOpen(true)}
            onKeyDown={handleInputKeyDown}
            placeholder="Search events, habits, people…"
            aria-label="Global search"
            className="sm:pr-12"
          />
          <Kbd className="text-foreground pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 sm:inline-flex">
            ⌘K
          </Kbd>
        </div>
        {/* The panel and its CommandList stay mounted (hidden) while closed: cmdk always
            points the input's aria-controls at the list id, so an unmounted list leaves
            a dangling reference that browser axe flags on every page. Content renders
            only while open. */}
        {/* A press here keeps focus in the input, so the blur above cannot
            take the list away before the click lands. */}
        <div
          hidden={!open}
          onMouseDown={(e) => e.preventDefault()}
          className="border-border bg-surface absolute top-full right-0 left-0 z-50 mt-2 overflow-hidden rounded-md border shadow-lg"
        >
          <CommandList>
            {open ? (
              <>
                {pendingCount > 0 || !hasFailed ? (
                  <CommandEmpty>
                    {pendingCount > 0 ? 'Searching…' : 'No results found.'}
                  </CommandEmpty>
                ) : null}
                {pages.length > 0 ? (
                  <CommandGroup heading="Pages">
                    {pages.map((page) => (
                      <CommandItem
                        key={page.route}
                        value={`page:${page.route}`}
                        onSelect={() => navigate(page.route)}
                      >
                        {page.label}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
                {eventResults !== null && eventResults.length > 0 ? (
                  <CommandGroup heading="Events">
                    {eventResults.map((event) => {
                      const start = shownStart(event)
                      return (
                        <CommandItem
                          key={event.id}
                          value={`event:${event.id}`}
                          onSelect={() => openEvent(event.title, start)}
                        >
                          <span>{event.title}</span>
                          <span className="text-muted-foreground ml-auto text-xs">
                            {start
                              ? start.toLocaleDateString(undefined, {
                                  month: 'short',
                                  day: 'numeric',
                                  year:
                                    start.getFullYear() === new Date().getFullYear()
                                      ? undefined
                                      : 'numeric',
                                })
                              : null}
                            {event.location ? ` · ${event.location}` : null}
                          </span>
                        </CommandItem>
                      )
                    })}
                    {eventResults.length >= GROUP_RESULT_LIMIT ? (
                      <CommandItem
                        value="events:all"
                        onSelect={() =>
                          navigate(
                            eventsViewHref({ ...DEFAULT_EVENTS_VIEW, q: query.trim(), past: true }),
                          )
                        }
                      >
                        Search titles on the Events page
                      </CommandItem>
                    ) : null}
                  </CommandGroup>
                ) : null}
                {habitResults !== null && habitResults.length > 0 ? (
                  <CommandGroup heading="Recurring">
                    {habitResults.map((habit) => (
                      <CommandItem
                        key={habit.id}
                        value={`habit:${habit.id}`}
                        onSelect={() => navigate(`/events?edit=${habit.id}`)}
                      >
                        {habit.title}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
                {reflectionResults !== null && reflectionResults.length > 0 ? (
                  <CommandGroup heading="Reflections">
                    {reflectionResults.map((reflection) => (
                      <CommandItem
                        key={reflection.id}
                        value={`reflection:${reflection.id}`}
                        onSelect={() => navigate(`/chat/${reflection.id}`)}
                      >
                        {reflection.title}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
                {userResults !== null && userResults.length > 0 ? (
                  <CommandGroup heading="People">
                    {userResults.map((user) => (
                      <CommandItem
                        key={user.username}
                        value={`user:${user.username}`}
                        onSelect={() => navigate(`/u/${user.username}`)}
                      >
                        <span>{user.name ?? user.username}</span>
                        <span className="text-muted-foreground ml-auto text-xs">
                          @{user.username}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
              </>
            ) : null}
          </CommandList>
          {/* Outside the list: a listbox may hold only its options. */}
          {hasFailed && pendingCount === 0 ? (
            <p role="alert" className="text-destructive-text px-4 py-3 text-sm">
              {SEARCH_FAILED_MESSAGE}
            </p>
          ) : null}
        </div>
      </Command>
    </div>
  )
}
