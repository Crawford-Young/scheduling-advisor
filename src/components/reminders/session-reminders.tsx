'use client'

import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { BellRing, X } from 'lucide-react'
import { useUse24h } from '@/components/chat/clock-setting'
import { Button, Card } from '@/lib/ui'
import { clockTime } from '@/lib/time-of-day'
import { dismissReminder, isReminderDismissed } from '@/lib/reminder-dismissals'
import { dueRemindersSchema, type DueReminder } from '@/lib/session-reminders'
import { REMINDER_DOCK_TOP_VAR } from '@/lib/tab-bar'
import { noticeActionError } from '@/lib/action-error-notice'
import { HTTP_UNAUTHORIZED, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

const MINUTES_PER_HOUR = 60

/**
 * Coming back to the app fires window `focus` and `visibilitychange` together:
 * one of them refetches, the other is skipped when it starts this soon after
 * the last fetch. Navigation fetches always run.
 */
const EVENT_REFETCH_DEDUPE_MS = 1_000

/**
 * The card docks at the bottom, never over the top bar, the quote line or a
 * page's own header row. Phones: above the tab bar (as the toasts clear it,
 * `TOAST_MOBILE_BOTTOM`) and above a page's sticky action bar, with a 0.5rem
 * gap (the Cy fab is hidden below md). From md: bottom right, above the Cy
 * fab's `--fab-clearance` (its 3.5rem, the 1.5rem inset, a 1rem gap and the
 * home-indicator `env(safe-area-inset-bottom)`), at
 * the fab's own 1.5rem inset, lifted with it over a sticky action bar.
 * Hidden while the page marks `data-no-fab` (the chat layout: /chat and a
 * conversation), whose composer or token prompt fills that bottom strip; the
 * fetches go on, so the card is back on the next page. `NO_DOCK_SELECTOR` is
 * the same mark, read in script: change the two together.
 * Toasts rise above the card (`usePublishDockTop`). The Cy fab, under the card
 * in z-order, can pass beneath it mid-drag: accepted, as the drag is momentary,
 * the fab's resting spots are clear of the card at normal viewport heights and
 * the card holds the actions.
 */
const NO_DOCK_SELECTOR = '[data-no-fab]'
const DOCK_CLASS =
  '[:root:has([data-no-fab])_&]:hidden inset-x-4 max-md:bottom-[calc(var(--tab-bar-clearance)+var(--sticky-action-bar-height,0px)+--spacing(2))] md:right-6 md:bottom-[calc(var(--fab-clearance)+var(--sticky-action-bar-height,0px))] md:left-auto md:w-md'

/**
 * The due list from its route. A plain fetch, never a server action (#822):
 * Next sends actions one at a time, so a save would wait behind this read.
 * Throws on any failure; a 401 as the error the signed-out notice knows.
 */
async function fetchDueReminders(): Promise<readonly DueReminder[]> {
  const response = await fetch('/api/reminders/due', { cache: 'no-store' })
  if (response.status === HTTP_UNAUTHORIZED) throw new Error(SIGNED_OUT_ACTION_MESSAGE)
  if (!response.ok) throw new Error(`The due reminders read answered ${response.status}`)
  return dueRemindersSchema.parse(await response.json())
}

/** Which card shows for a due list: the earliest not dismissed on this device. */
function shownKey(reminders: readonly DueReminder[]): string | undefined {
  const first = reminders.find((r) => !isReminderDismissed(r))
  return first === undefined ? undefined : reminderKey(first)
}

/** The card's identity: a moved event is a new card. */
function reminderKey(reminder: DueReminder): string {
  return `${reminder.id}@${reminder.startAt}`
}

/** Milliseconds from now to an ISO instant; zero or less once it has passed. */
function msUntil(instant: string): number {
  return new Date(instant).getTime() - Date.now()
}

/** The session page a card opens. */
function sessionHref(reminder: DueReminder): string {
  return `/sessions/${reminder.id}`
}

/**
 * "Starts at 10:00" or "Started at 10:00", in the viewer's own zone and on the
 * clock their setting names. `started` is the start timer's word: it wins over a clock read a moment early.
 */
function whenLabel(startAt: string, started: boolean, use24h: boolean): string {
  const start = new Date(startAt)
  const time = clockTime(start.getHours() * MINUTES_PER_HOUR + start.getMinutes(), use24h)
  return started || msUntil(startAt) <= 0 ? `Started at ${time}` : `Starts at ${time}`
}

/** A click Next leaves to the browser (new tab, window or download): modified, or not the primary button. */
function opensNewTab(event: React.MouseEvent): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0
}

/** Focus `main` (made focusable without joining the tab order) so focus never drops to body. */
function focusMain(): void {
  const main = document.querySelector('main')
  if (main === null) return
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1
  main.focus()
}

/**
 * Publishes `REMINDER_DOCK_TOP_VAR` on `<html>` while the dock takes up room,
 * so toasts can rise above it. An empty or `display: none` dock has no height.
 */
function usePublishDockTop(ref: React.RefObject<HTMLDivElement | null>): void {
  const publish = useCallback((): void => {
    const root = document.documentElement
    const box = ref.current!.getBoundingClientRect()
    const next = box.height > 0 ? `${root.clientHeight - box.top}px` : ''
    // Only on change: the style observer below would otherwise see its own write, forever.
    if (root.style.getPropertyValue(REMINDER_DOCK_TOP_VAR) === next) return
    if (next === '') root.style.removeProperty(REMINDER_DOCK_TOP_VAR)
    else root.style.setProperty(REMINDER_DOCK_TOP_VAR, next)
  }, [ref])

  // After every render: a new card or a route change can move the dock.
  useLayoutEffect(publish)

  // A layout effect, so it stops observing in the commit that empties the ref: a passive
  // cleanup runs later, and a resize reported in between would find no dock to measure.
  useLayoutEffect(() => {
    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(publish)
      resizeObserver.observe(ref.current!)
    }
    // A sticky action bar moves the card without resizing it; the bar announces
    // itself through its height variable in <html>'s style.
    const styleObserver = new MutationObserver(publish)
    styleObserver.observe(document.documentElement, { attributeFilter: ['style'] })
    window.addEventListener('resize', publish)
    return () => {
      resizeObserver?.disconnect()
      styleObserver.disconnect()
      window.removeEventListener('resize', publish)
      document.documentElement.style.removeProperty(REMINDER_DOCK_TOP_VAR)
    }
  }, [publish, ref])
}

/**
 * In-app session reminders (cybond-specs#5, phase A): the session user's due
 * reminders, fetched on every navigation, on window focus and when the page
 * becomes visible again (no poll; a focus and a visibility change together
 * fetch once). ONE card shows at a time, the earliest due, with "+N more"
 * when others wait, docked at the bottom (`DOCK_CLASS`, hidden on chat) clear of the top bar,
 * the quote line, page header rows, the tab bar and the Cy fab; like a toast
 * it may float over the page's scrolling content. Dismissing or opening it
 * hides it on this device only (`reminder-dismissals`). A dismiss moves focus
 * to the next card's dismiss button, or to `main` when none is left; an open
 * holds focus on `main` and lands it there again when the session page
 * arrives (a session page already showing is treated as a dismiss). A refetch that removes or
 * replaces the card while focus is in it hands focus to `main`, as does a
 * route change to a `data-no-fab` page, which hides the card under it.
 * A modified (incl. Alt) or middle click is left to the browser and leaves the card and focus alone.
 * "Starts at" turns to "Started at" on a timer set for the start. A failed
 * fetch shows nothing.
 */
export function SessionReminders(): React.JSX.Element {
  const pathname = usePathname()
  const use24h = useUse24h()
  const [reminders, setReminders] = useState<readonly DueReminder[]>([])
  // Bumped on a dismissal so the list re-reads this device's dismissals.
  const [dismissals, setDismissals] = useState(0)
  const latestRequest = useRef(0)
  const lastStarted = useRef(0)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const dismissRef = useRef<HTMLButtonElement>(null)
  // Where focus goes once a hidden card has left the DOM.
  const moveFocus = useRef<'next' | 'main' | undefined>(undefined)
  // The session page an "Open session" is on its way to.
  const openedHref = useRef<string | undefined>(undefined)
  const shown = useRef<string | undefined>(undefined)
  const focusMainOnChange = useRef(false)
  // The key of the card whose start timer has fired.
  const [startedKey, setStartedKey] = useState<string | undefined>(undefined)
  usePublishDockTop(wrapperRef)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++latestRequest.current
    lastStarted.current = Date.now()
    let next: readonly DueReminder[] = []
    let failure: unknown
    try {
      next = await fetchDueReminders()
    } catch (error) {
      failure = error
    }
    // A newer read answers for this one, and a card that is gone (signed out) has nothing to say.
    if (request !== latestRequest.current) return
    if (failure !== undefined) noticeActionError(failure)
    // The card is about to go or change under the reader's focus.
    const focusInside = wrapperRef.current?.contains(document.activeElement) === true
    if (focusInside && shownKey(next) !== shown.current) focusMainOnChange.current = true
    setReminders(next)
  }, [])

  useEffect(() => {
    void refresh()
  }, [pathname, refresh])

  useEffect(
    () => () => {
      latestRequest.current += 1
    },
    [],
  )

  // Before paint, while the hidden card's control is still the active element:
  // a browser drops focus from a `display: none` subtree to `body` soon after.
  useLayoutEffect(() => {
    const opened = openedHref.current
    openedHref.current = undefined
    const active = document.activeElement
    const inCard = wrapperRef.current?.contains(active) === true
    // The opened session's page has arrived: `main` holds it, and the router
    // moves no focus itself. A control the page focused on its own keeps it.
    const unclaimed = active === null || active === document.body || active.tagName === 'MAIN'
    if (pathname === opened && (inCard || unclaimed)) focusMain()
    else if (inCard && document.querySelector(NO_DOCK_SELECTOR) !== null) focusMain()
  }, [pathname])

  useEffect(() => {
    function refreshUnlessRecent(): void {
      if (Date.now() - lastStarted.current >= EVENT_REFETCH_DEDUPE_MS) void refresh()
    }
    function handleFocus(): void {
      refreshUnlessRecent()
    }
    // An installed app coming back to the front may fire no window focus.
    function handleVisibility(): void {
      if (document.visibilityState === 'visible') refreshUnlessRecent()
    }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [refresh])

  useEffect(() => {
    const target = moveFocus.current
    if (target === undefined) return
    moveFocus.current = undefined
    if (target === 'main' || dismissRef.current === null) focusMain()
    else dismissRef.current.focus()
  }, [dismissals])

  function hide(reminder: DueReminder, focusTarget: 'next' | 'main'): void {
    dismissReminder(reminder)
    moveFocus.current = focusTarget
    setDismissals((n) => n + 1)
  }

  /**
   * Focus waits on `main`, never on the next card (a second Enter would open
   * the wrong session) and never on `body`, then lands on `main` again when
   * the session page arrives. A session page already showing gets no route
   * change, so its open is a dismiss.
   */
  function open(reminder: DueReminder): void {
    const href = sessionHref(reminder)
    if (pathname === href) {
      hide(reminder, 'next')
      return
    }
    openedHref.current = href
    hide(reminder, 'main')
  }

  const visible = reminders.filter((r) => !isReminderDismissed(r))
  const current = visible[0]
  const more = visible.length - 1
  const currentKey = current === undefined ? undefined : reminderKey(current)
  const currentStartAt = current?.startAt

  useEffect(() => {
    shown.current = currentKey
    if (!focusMainOnChange.current) return
    focusMainOnChange.current = false
    focusMain()
  }, [currentKey])

  useEffect(() => {
    if (currentKey === undefined || currentStartAt === undefined) return
    const untilStart = msUntil(currentStartAt)
    if (untilStart <= 0) return
    const timer = window.setTimeout(() => setStartedKey(currentKey), untilStart)
    return () => window.clearTimeout(timer)
  }, [currentKey, currentStartAt])

  // The live region is always mounted; the labelled section exists only with
  // a card in it, so there is never an empty landmark.
  return (
    <div
      ref={wrapperRef}
      aria-live="polite"
      className={`pointer-events-none fixed z-40 mx-auto max-w-md ${DOCK_CLASS}`}
    >
      {current !== undefined && (
        // Keyed: a focused control of one card is never reused for the next.
        <section key={currentKey} aria-label="Session reminders">
          <Card className="pointer-events-auto flex items-center gap-3 py-1 pr-1 pl-3 shadow-lg">
            <BellRing className="text-accent-text size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-foreground truncate text-sm font-medium">{current.title}</p>
              <p className="text-muted-foreground text-xs">
                {whenLabel(current.startAt, startedKey === currentKey, use24h)}
                {more > 0 && <span> · +{more} more</span>}
              </p>
            </div>
            <Button asChild size="sm" className="min-h-11 shrink-0">
              {/* The name starts with the visible text (WCAG 2.5.3, label in name). */}
              <Link
                href={sessionHref(current)}
                aria-label={`Open session: ${current.title}`}
                onClick={(event) => {
                  // A new-tab click leaves this tab, its card and its focus as they are.
                  if (opensNewTab(event)) return
                  open(current)
                }}
              >
                Open session
              </Link>
            </Button>
            <button
              ref={dismissRef}
              type="button"
              aria-label={`Dismiss reminder: ${current.title}`}
              onClick={() => hide(current, 'next')}
              className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring flex size-11 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </Card>
        </section>
      )}
    </div>
  )
}
