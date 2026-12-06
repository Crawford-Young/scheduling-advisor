'use client'

import * as React from 'react'
import { useId, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { ClipboardList, Play, Volume2, VolumeX } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { Badge, Button, Toggle, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { formatDay, formatItemCount } from '@/lib/session-plan-format'
import { useIsClient } from '@/hooks/use-is-client'
import {
  buildTimerSegments,
  describeSegment,
  totalSeconds,
  type TimerSegment,
} from '@/lib/session-timer'
import { playDoneCue, playSegmentCue, playStartCue, unlockTimerAudio } from '@/lib/timer-audio'
import { useTimerMute } from '@/hooks/use-timer-mute'
import {
  initialItemDraft,
  markDoneIfUnset,
  matchesSavedResults,
  type ItemDraft,
  type SavedCheckIn,
} from '@/lib/check-in-draft'
import type { SessionItem, SessionPlan, SessionRoute } from '@/lib/schemas/session-plan'
import { OpenChatButton } from '@/components/chat/open-chat-button'
import { CheckInSection } from './check-in-section'
import { ItemTimerPanel, TimerLauncher } from './item-timer'
import { PlanItem } from './plan-item'

const MEDICAL_LINE = 'This plan is not medical advice.'
const DONE_ANNOUNCEMENT = 'Done'
const ICON_CLASS = 'size-4'

interface SessionPlanViewProps {
  readonly eventId: string
  /** The event's title; it reaches Cy only as composer text, never as markup. */
  readonly title: string
  /** ISO instant, or null for an unscheduled event. */
  readonly startAt: string | null
  readonly plan: SessionPlan | null
  /** The session's saved check-in, or null before the first one. */
  readonly checkIn: SavedCheckIn | null
  /** False when the event has no start time: a check-in needs one, so no form is shown. */
  readonly canCheckIn: boolean
  /** Planned length in whole minutes, or null when the event has no timed range. */
  readonly durationMin: number | null
}

/** What renders in an item's timer slots: the compact launcher, or the open panel. */
interface ItemTimerSlots {
  readonly launcher: React.ReactNode
  readonly panel: React.ReactNode
}

/**
 * The live region's text, plus a counter used as the key of the node holding it,
 * so repeating the same text ("Get ready, Walk" twice) replaces the node and is
 * announced again rather than ignored as unchanged.
 */
interface Announcement {
  readonly text: string
  readonly id: number
}

/**
 * The "Ask Cy for a plan" composer text, naming the session so Cy knows which
 * one. The day is LOCAL, so it is added only in the browser.
 */
function planRequest(title: string, startAt: string | null, isClient: boolean): string {
  const day = isClient && startAt !== null ? ` on ${formatDay(new Date(startAt))}` : ''
  return `Can you write a session plan for "${title}"${day}?`
}

/** The open timer: which item, and a run number so reopening it restarts it. */
interface OpenTimer {
  readonly itemId: string
  readonly run: number
}

/** Edited item drafts, by route id then item id; untouched items derive their draft. */
type DraftEdits = Readonly<Record<string, Readonly<Record<string, ItemDraft>>>>

const NO_TIME_LINE = "This session has no time, so it can't be checked in."

/**
 * True when the saved check-in has a result for every item of the route, each
 * still in the item's current kind and value count (see `matchesSavedResults`).
 */
function coversRoute(plan: SessionPlan, routeId: string, checkIn: SavedCheckIn): boolean {
  const route = plan.routes.find((r) => r.id === routeId)
  if (route === undefined) return false
  return matchesSavedResults(route.items, checkIn.results)
}

/** The route a saved check-in belongs to: its own, else (stored without one) the first. */
function savedRouteOf(plan: SessionPlan | null, checkIn: SavedCheckIn | null): string | null {
  if (plan === null || checkIn === null) return null
  return checkIn.routeId ?? plan.routes[0]!.id
}

/**
 * The session's stats line, route chooser and ordered item list, with a
 * built-in timer on every item whose dose holds a time. The route choice is
 * client state only (first route by default) — the check-in slice stores the
 * route taken; nothing is persisted here. One timer runs at a time: opening
 * another unmounts (and so resets) the open one.
 */
export function SessionPlanView({
  eventId,
  title,
  startAt,
  plan,
  checkIn,
  canCheckIn,
  durationMin,
}: SessionPlanViewProps): React.JSX.Element {
  const baseId = useId()
  const isClient = useIsClient()
  const savedRoute = savedRouteOf(plan, checkIn)
  // Open on the saved check-in's route; else the first (sessionPlanSchema
  // guarantees at least one route, so routes[0] always exists).
  const [routeId, setRouteId] = useState(() =>
    plan === null ? '' : (plan.routes.find((r) => r.id === savedRoute) ?? plan.routes[0]!).id,
  )
  const route =
    plan === null ? null : (plan.routes.find((r) => r.id === routeId) ?? plan.routes[0]!)
  const hasChoice = plan !== null && plan.routes.length > 1
  const helpId = `${baseId}-route-help`

  const [openTimer, setOpenTimer] = useState<OpenTimer | null>(null)
  const [announcement, setAnnouncement] = useState<Announcement>({ text: '', id: 0 })
  const [muted, setMuted] = useTimerMute()
  // Index-aligned with the route's items; null where the dose holds no time.
  const itemSegments = useMemo(
    () => (route?.items ?? []).map((item) => buildTimerSegments(item.dose)),
    [route],
  )
  const timedItems = (route?.items ?? []).filter((_, index) => itemSegments[index] !== null)

  // Check-in drafts live here, not in the section, so a finished timer can mark
  // its item done. `cleanRoute` is the route whose drafts match the saved
  // check-in — only when that check-in covers every item in the plan's current
  // kinds and value counts, since anything else can't be what a save of this
  // form would send; any edit on it makes it unsaved. `editCount` versions the drafts: a save lands as clean only when
  // no edit happened while it was in flight (the ref is read after the await).
  const [edits, setEdits] = useState<DraftEdits>({})
  const [cleanRoute, setCleanRoute] = useState(() =>
    plan !== null &&
    checkIn !== null &&
    savedRoute !== null &&
    coversRoute(plan, savedRoute, checkIn)
      ? savedRoute
      : null,
  )
  const [editCount, setEditCount] = useState(0)
  const editCountRef = useRef(0)
  const [savedHere, setSavedHere] = useState(false)
  const checkedIn = checkIn !== null || savedHere

  function draftFor(r: SessionRoute, item: SessionItem): ItemDraft {
    const saved = savedRoute === r.id ? checkIn?.results : undefined
    return (
      edits[r.id]?.[item.id] ??
      initialItemDraft(
        item,
        saved?.find((result) => result.itemId === item.id),
      )
    )
  }

  function changeItem(r: SessionRoute, itemId: string, draft: ItemDraft): void {
    setEdits((current) => ({ ...current, [r.id]: { ...current[r.id], [itemId]: draft } }))
    setCleanRoute((current) => (current === r.id ? null : current))
    editCountRef.current += 1
    setEditCount(editCountRef.current)
  }

  function announce(text: string): void {
    setAnnouncement((current) => ({ text, id: current.id + 1 }))
  }

  // Every run start: opening a timer, Start after Reset, or Restart. Runs
  // inside the click, so the audio context may start (autoplay policy).
  function startRun(item: SessionItem): void {
    unlockTimerAudio()
    if (!muted) playStartCue()
    announce(`Get ready, ${item.name}`)
  }

  function openItemTimer(item: SessionItem): void {
    startRun(item)
    setOpenTimer((current) => ({ itemId: item.id, run: (current?.run ?? 0) + 1 }))
  }

  function handleSegmentChange(prev: TimerSegment, next: TimerSegment): void {
    if (!muted) playSegmentCue(prev, next)
    announce(describeSegment(next))
  }

  function handleDone(r: SessionRoute, item: SessionItem): void {
    if (!muted) playDoneCue()
    announce(DONE_ANNOUNCEMENT)
    // Hand-off: a finished timer marks its item Done, unless already chosen.
    const current = draftFor(r, item)
    const next = markDoneIfUnset(current)
    if (next !== current) changeItem(r, item.id, next)
  }

  function renderTimer(
    r: SessionRoute,
    item: SessionItem,
    segments: readonly TimerSegment[] | null,
  ): ItemTimerSlots {
    if (segments === null) return { launcher: null, panel: null }
    if (openTimer?.itemId !== item.id) {
      return {
        launcher: (
          <TimerLauncher
            itemName={item.name}
            totalSeconds={totalSeconds(segments)}
            onStart={() => openItemTimer(item)}
          />
        ),
        panel: null,
      }
    }
    const nextItem = timedItems[timedItems.indexOf(item) + 1] ?? null
    return {
      launcher: null,
      panel: (
        <ItemTimerPanel
          key={openTimer.run}
          itemName={item.name}
          diagram={item.diagram}
          diagramDecorative
          segments={segments}
          onStart={() => startRun(item)}
          onResume={unlockTimerAudio}
          onSegmentChange={handleSegmentChange}
          onDone={() => handleDone(r, item)}
          nextItem={
            nextItem === null
              ? null
              : { name: nextItem.name, onOpen: () => openItemTimer(nextItem) }
          }
        />
      ),
    }
  }

  return (
    // `relative` keeps the sr-only live region from escaping into the scroller.
    <div className="relative space-y-6">
      {(durationMin !== null || route !== null) && (
        <p
          data-testid="session-stats"
          // Header meta: the page's 24px rhythm less 16 puts it 8px under the
          // title block, the same step as the when line above the title.
          className="text-muted-foreground -mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
        >
          {durationMin !== null && <span>{durationMin} min</span>}
          {route !== null && <span>{formatItemCount(route.items.length)}</span>}
          {hasChoice && route !== null && (
            <Badge asChild variant="secondary">
              <span>{route.name}</span>
            </Badge>
          )}
          {checkedIn && (
            <Badge asChild variant="outline">
              <span>Checked in</span>
            </Badge>
          )}
        </p>
      )}

      {hasChoice && (
        <div className="space-y-2">
          <ToggleGroup
            type="single"
            role="radiogroup"
            aria-label="Route"
            aria-describedby={helpId}
            variant="outline"
            value={routeId}
            onValueChange={(value) => {
              // A single ToggleGroup lets the pressed item un-press; a route
              // must always be chosen, so ignore the empty value.
              if (value !== '') {
                setRouteId(value)
                setOpenTimer(null)
              }
            }}
            className="flex-wrap justify-start"
          >
            {plan.routes.map((r) => (
              <ToggleGroupItem key={r.id} value={r.id}>
                {r.name}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p id={helpId} className="text-muted-foreground text-sm">
            Chosen when you start.
          </p>
        </div>
      )}

      {route === null ? (
        <EmptyPanel
          testId="session-no-plan"
          icon={ClipboardList}
          headingLevel={2}
          title="No session plan yet"
          description="Cy or you can add one later, with the exercises and how much of each."
          className="border-border rounded-xl border border-dashed"
          action={
            <>
              <OpenChatButton
                label="Ask Cy for a plan"
                prefill={planRequest(title, startAt, isClient)}
              />
              <Link
                href="/calendar"
                className="text-foreground text-sm font-medium underline underline-offset-4"
              >
                Back to calendar
              </Link>
            </>
          }
        />
      ) : (
        <section aria-labelledby={`${baseId}-plan`} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id={`${baseId}-plan`} className="text-lg font-semibold">
              Plan
            </h2>
            {timedItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-3">
                <Toggle
                  variant="outline"
                  size="sm"
                  pressed={muted}
                  onPressedChange={setMuted}
                  aria-label="Mute timer sounds"
                >
                  {muted ? (
                    <VolumeX aria-hidden="true" className={ICON_CLASS} />
                  ) : (
                    <Volume2 aria-hidden="true" className={ICON_CLASS} />
                  )}
                </Toggle>
                <Button type="button" size="sm" onClick={() => openItemTimer(timedItems[0]!)}>
                  <Play aria-hidden="true" className={ICON_CLASS} />
                  Start session
                </Button>
              </div>
            )}
          </div>
          <ol aria-label="Plan items" className="space-y-3">
            {route.items.map((item, index) => {
              const { launcher, panel } = renderTimer(route, item, itemSegments[index]!)
              return (
                <PlanItem
                  key={item.id}
                  item={item}
                  index={index}
                  // Plan ids are free text (may hold spaces), so the DOM id uses the position.
                  headingId={`${baseId}-item-${index}`}
                  launcher={launcher}
                  panel={panel}
                />
              )
            })}
          </ol>
          <p role="status" className="sr-only">
            <span key={announcement.id}>{announcement.text}</span>
          </p>
          <p className="text-muted-foreground text-sm">{MEDICAL_LINE}</p>
        </section>
      )}

      {route !== null && !canCheckIn && (
        <section aria-labelledby={`${baseId}-check-in`} className="space-y-1">
          <h2 id={`${baseId}-check-in`} className="text-lg font-semibold">
            Check in
          </h2>
          <p className="text-muted-foreground text-sm">{NO_TIME_LINE}</p>
        </section>
      )}

      {route !== null && canCheckIn && (
        <CheckInSection
          // Per route, so a save error never carries onto another route.
          key={route.id}
          eventId={eventId}
          route={route}
          drafts={route.items.map((item) => draftFor(route, item))}
          saved={cleanRoute === route.id}
          editCount={editCount}
          onItemChange={(itemId, draft) => changeItem(route, itemId, draft)}
          onSaved={(atEdit) => {
            setSavedHere(true)
            if (atEdit === editCountRef.current) setCleanRoute(route.id)
          }}
        />
      )}
    </div>
  )
}
