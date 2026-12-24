'use client'

import * as React from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Check,
  ChevronDown,
  CircleCheck,
  ClipboardList,
  Pencil,
  Play,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { StickyActionBar } from '@/components/ui-shims/sticky-action-bar'
import { Badge, Button, Toggle, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { cn } from '@/lib/utils'
import { formatDay, formatDose, formatItemCount } from '@/lib/session-plan-format'
import { useIsClient } from '@/hooks/use-is-client'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useIsScrollable } from '@/hooks/use-is-scrollable'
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
import { CheckInMeasureFields } from '@/components/goals/check-in-measure-fields'
import {
  measureDraftsDirty,
  type CheckInMeasureField,
  type MeasureDraft,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import { DAY_DID_LABEL, DAY_DIDNT_LABEL, readWholeEventCheckIn } from '@/lib/day-check-in'
import { CheckInFields, CheckInResultChoice } from './check-in-fields'
import { ExerciseDiagramView } from './exercise-diagram'
import { ItemTimerPanel, TimerLauncher } from './item-timer'
import { afterPlanEdit, type RouteEdits } from './plan-edit-drafts'
import { PlanEditor } from './plan-editor'
import { CircuitParts, CueList, formatIndex } from './plan-item'
import { useCheckInSave } from './use-check-in-save'

const MEDICAL_LINE = 'This plan is not medical advice.'
const DONE_ANNOUNCEMENT = 'Done'
const PLAN_SAVED_ANNOUNCEMENT = 'Plan saved'
const SKIPPED_ANNOUNCEMENT = 'All exercises marked skipped'
const NO_TIME_LINE = "This session has no time, so it can't be checked in."
const DETAILS_HINT = 'Open Details on an exercise to see it here.'
const ICON_CLASS = 'size-4'
const DETAILS_COLUMN_LABEL = 'Exercise details'
// From lg the details column sticks near main's top edge and is never taller
// than what main shows between there and the Cy fab's strip above the action
// bar; past that it scrolls inside itself (#215). `--topbar-height` and
// `--fab-clearance` live in globals.css (sizes in src/lib/fab-layout.ts), and
// the bar publishes its own height. It starts 16px under main, or below a fab
// dragged top right: the fab hook publishes where that fab ends as
// `--fab-top-clearance`, measured from the viewport's top, so the top bar's
// height comes off it. It takes focus, so the keyboard can scroll it when no
// field is inside, only while it scrolls. `outline-hidden` (not `outline-none`)
// keeps a focus outline in forced-colors mode, where the ring is not drawn.
const DETAILS_COLUMN_CLASS =
  'border-border focus-visible:ring-ring rounded-xl border p-4 focus-visible:ring-2 focus-visible:outline-hidden lg:[--details-top:max(--spacing(4),calc(var(--fab-top-clearance,0px)-var(--topbar-height)))] lg:sticky lg:top-(--details-top) lg:max-h-[calc(100dvh-var(--topbar-height)-var(--details-top)-var(--sticky-action-bar-height,0px)-var(--fab-clearance))] lg:overflow-y-auto'
// From lg the open row's details sit in a second column beside the list.
const NO_MEASURE_FIELDS: readonly CheckInMeasureField[] = []
// In rem, like Tailwind's `lg:` (64rem), so a larger root font size moves both together.
const WIDE_QUERY = '(min-width: 64rem)'

interface SessionPlanViewProps {
  readonly eventId: string
  /** The event's title; it reaches Cy only as composer text, never as markup. */
  readonly title: string
  /** ISO instant, or null for an unscheduled event. */
  readonly startAt: string | null
  readonly plan: SessionPlan | null
  /** A later change to its series' time, days, length or end date would replace this session. */
  readonly replacedBySeriesEdit?: boolean
  /** The session's saved check-in, or null before the first one. */
  readonly checkIn: SavedCheckIn | null
  /** False when the event has no start time: a check-in needs one, so no form is shown. */
  readonly canCheckIn: boolean
  /** Planned length in whole minutes, or null when the event has no timed range. */
  readonly durationMin: number | null
  /** The goal values this check-in asks for (cybond-specs#39); none when its habit has no goal. */
  readonly measureFields?: readonly CheckInMeasureField[]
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
type DraftEdits = Readonly<Record<string, RouteEdits>>

/** What the plan editor started from, held while the page refreshes; both null for a first plan. */
interface PlanEditing {
  readonly base: SessionPlan | null
  readonly route: SessionRoute | null
}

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

/** True when an item's details hold anything: cues, a picture, circuit parts or check-in fields. */
function hasDetails(item: SessionItem, canCheckIn: boolean): boolean {
  return (
    canCheckIn || item.cues.length > 0 || item.diagram !== undefined || item.dose.kind === 'circuit'
  )
}

interface ItemDetailProps {
  readonly id: string
  readonly item: SessionItem
  /** Wide, the column sits away from the row, so it repeats the item's name. */
  readonly showName: boolean
  /** The check-in fields' draft and id prefix, or null when the session can't be checked in. */
  readonly checkIn: {
    readonly draft: ItemDraft
    readonly fieldId: string
    readonly onChange: (draft: ItemDraft) => void
  } | null
}

/** One item's details: its picture and cues, circuit parts, and the check-in numbers. */
function ItemDetail({ id, item, showName, checkIn }: ItemDetailProps): React.JSX.Element {
  return (
    <div id={id} role="group" aria-label={`Details, ${item.name}`} className="min-w-0 space-y-4">
      {showName && <p className="font-semibold break-words">{item.name}</p>}
      {(item.diagram !== undefined || item.cues.length > 0) && (
        // Stacked on phones, so the cues keep the column's full width.
        <div className="flex flex-col gap-3 sm:flex-row sm:gap-4">
          {item.diagram !== undefined && (
            <ExerciseDiagramView diagram={item.diagram} itemName={item.name} size="thumbnail" />
          )}
          <CueList cues={item.cues} />
        </div>
      )}
      {item.dose.kind === 'circuit' && (
        <CircuitParts itemName={item.name} parts={item.dose.parts} compact={false} />
      )}
      {checkIn !== null && (
        <CheckInFields
          item={item}
          draft={checkIn.draft}
          fieldId={checkIn.fieldId}
          onChange={checkIn.onChange}
        />
      )}
    </div>
  )
}

/**
 * The whole-event "day check-in" answer saved for this event, read-only; nothing
 * for a route check-in or none. Plain text only: the note is never markup.
 */
function DayCheckInAnswer({
  checkIn,
}: {
  readonly checkIn: SavedCheckIn | null
}): React.JSX.Element | null {
  const day = checkIn === null ? null : readWholeEventCheckIn(checkIn.routeId, checkIn.results)
  if (day === null) return null
  return (
    <p data-testid="day-check-in-answer" className="text-sm break-words">
      <span className="font-medium">
        Day check-in: {day.answer === 'did' ? DAY_DID_LABEL : DAY_DIDNT_LABEL}
      </span>
      {day.note !== '' && <span className="text-muted-foreground"> · {day.note}</span>}
    </p>
  )
}

function SaveStatus({
  pending,
  saved,
}: {
  readonly pending: boolean
  readonly saved: boolean
}): React.JSX.Element {
  if (pending) return <span className="text-muted-foreground">Saving…</span>
  if (!saved) return <span className="text-muted-foreground">Not saved yet.</span>
  return (
    <span className="inline-flex items-center gap-1.5 font-medium">
      <CircleCheck aria-hidden="true" className={`${ICON_CLASS} text-success`} />
      Saved.
    </span>
  )
}

/**
 * The session's stats line, route chooser and ONE list of exercise rows: each
 * row holds its dose, a timer Start, the Done / Partly / Skipped result and a
 * Details disclosure (cues, picture, circuit parts and the check-in numbers),
 * one open at a time — in the row on phones, in a second column from lg. Start
 * session and Save check-in sit in a sticky bar at the bottom. The route choice
 * is client state only (first route by default) — the check-in stores the route
 * taken. One timer runs at a time: opening another unmounts (and so resets) the
 * open one.
 */
export function SessionPlanView({
  eventId,
  title,
  startAt,
  plan,
  replacedBySeriesEdit = false,
  checkIn,
  canCheckIn,
  durationMin,
  measureFields = NO_MEASURE_FIELDS,
}: SessionPlanViewProps): React.JSX.Element {
  const baseId = useId()
  const isClient = useIsClient()
  const isWide = useMediaQuery(WIDE_QUERY)
  const [detailsRef, detailsScroll] = useIsScrollable()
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
  const detailId = `${baseId}-detail`
  const errorId = `${baseId}-error`

  const [openTimer, setOpenTimer] = useState<OpenTimer | null>(null)
  const [announcement, setAnnouncement] = useState<Announcement>({ text: '', id: 0 })
  const [muted, setMuted] = useTimerMute()
  // Index-aligned with the route's items; null where the dose holds no time.
  const itemSegments = useMemo(
    () => (route?.items ?? []).map((item) => buildTimerSegments(item.dose)),
    [route],
  )
  const timedItems = (route?.items ?? []).filter((_, index) => itemSegments[index] !== null)

  // The open row's details: undefined until a row is opened or closed. Wide,
  // the column is always there, so an untouched page shows the first row.
  const [openDetail, setOpenDetail] = useState<string | null | undefined>(undefined)
  const firstWithDetails = route?.items.find((item) => hasDetails(item, canCheckIn))
  const shownDetail = openDetail === undefined ? (isWide ? firstWithDetails?.id : null) : openDetail
  const detailItem = route?.items.find((item) => item.id === shownDetail) ?? null

  // Check-in drafts live here, so a finished timer can mark its item done.
  // `cleanRoute` is the route whose drafts match the saved check-in — only when
  // that check-in covers every item in the plan's current kinds and value
  // counts, since anything else can't be what a save of this form would send;
  // any edit on it makes it unsaved. `editCount` versions the drafts: a save
  // lands as clean only when no edit happened while it was in flight.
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
  // Goal values: edits and the drafts last saved; an untouched field shows its saved value.
  const [measureDrafts, setMeasureDrafts] = useState<MeasureDrafts>({})
  const [savedMeasures, setSavedMeasures] = useState<MeasureDrafts>({})
  const checkedIn = checkIn !== null || savedHere

  const [editing, setEditing] = useState<PlanEditing | null>(null)
  // Closing the editor returns focus to the button that opens it. After a first
  // plan that is Edit plan, which exists only once the refreshed page brings the
  // plan, so the wish waits for it.
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const writeButtonRef = useRef<HTMLButtonElement>(null)
  const focusWish = useRef<typeof editButtonRef | null>(null)
  useEffect(() => {
    const button = focusWish.current?.current ?? null
    if (button === null) return
    focusWish.current = null
    button.focus()
  })

  function draftFor(r: SessionRoute, item: SessionItem): ItemDraft {
    const edit = edits[r.id]?.[item.id]
    const saved = savedRoute === r.id ? checkIn?.results : undefined
    return (
      edit ??
      initialItemDraft(
        item,
        saved?.find((result) => result.itemId === item.id),
      )
    )
  }

  function countEdit(): void {
    editCountRef.current += 1
    setEditCount(editCountRef.current)
  }

  function markUnsaved(r: SessionRoute): void {
    setCleanRoute((current) => (current === r.id ? null : current))
    countEdit()
  }

  function changeItem(r: SessionRoute, itemId: string, draft: ItemDraft): void {
    setEdits((current) => ({ ...current, [r.id]: { ...current[r.id], [itemId]: draft } }))
    markUnsaved(r)
  }

  /** Every exercise becomes Skipped; numbers already typed stay in the drafts. */
  function skipSession(r: SessionRoute): void {
    const skipped = r.items.map((item): [string, ItemDraft] => [
      item.id,
      { ...draftFor(r, item), status: 'skipped' },
    ])
    setEdits((current) => ({ ...current, [r.id]: Object.fromEntries(skipped) }))
    markUnsaved(r)
    announce(SKIPPED_ANNOUNCEMENT)
  }

  function changeMeasure(measureId: string, draft: MeasureDraft): void {
    setMeasureDrafts((current) => ({ ...current, [measureId]: draft }))
    countEdit()
  }

  const measures = { fields: measureFields, drafts: measureDrafts, saved: savedMeasures }
  const save = useCheckInSave({
    eventId,
    // Unused without a route: no bar renders, so save never runs.
    route: route ?? { id: '', name: '', items: [] },
    drafts: route === null ? [] : route.items.map((item) => draftFor(route, item)),
    editCount,
    routeClean: route !== null && cleanRoute === route.id,
    measures,
    onSaved: (atEdit) => {
      setSavedHere(true)
      if (route !== null && atEdit === editCountRef.current) setCleanRoute(route.id)
    },
    // A draft problem opens the item at fault, so its fields are in view.
    onItemProblem: setOpenDetail,
    onMeasuresSaved: setSavedMeasures,
  })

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
          // The open details' thumbnail already names the picture: announce it once.
          diagramDecorative={detailItem?.id === item.id}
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

  function chooseRoute(value: string): void {
    // A single ToggleGroup lets the pressed item un-press; a route must always
    // be chosen, so ignore the empty value.
    if (value === '') return
    setRouteId(value)
    setOpenTimer(null)
    setOpenDetail(undefined)
    // The error belongs to the other route's drafts.
    save.clear()
  }

  function openEditor(): void {
    setOpenTimer(null)
    // The error can name an exercise the edit renames or removes.
    save.clear()
    setEditing({ base: plan, route })
  }

  function closeEditor(focusTo: typeof editButtonRef): void {
    focusWish.current = focusTo
    setOpenDetail(undefined)
    setEditing(null)
  }

  function handlePlanSaved(before: SessionRoute | null, after: SessionRoute): void {
    if (before !== null) {
      const { edits: kept, keepsCheckIn } = afterPlanEdit(
        before,
        after,
        edits[before.id] ?? {},
        (item) => draftFor(before, item),
      )
      setEdits((current) => ({ ...current, [before.id]: kept }))
      if (!keepsCheckIn) markUnsaved(before)
    }
    closeEditor(editButtonRef)
    announce(PLAN_SAVED_ANNOUNCEMENT)
  }

  const showBar = route !== null && (timedItems.length > 0 || canCheckIn)

  // Keyed, so it stays the same node (and is heard) when the editor closes.
  const liveRegion = (
    <p key="announcements" role="status" className="sr-only">
      <span key={announcement.id}>{announcement.text}</span>
    </p>
  )

  if (editing !== null) {
    return (
      <div data-page-fill className="relative">
        <PlanEditor
          eventId={eventId}
          base={editing.base}
          route={editing.route}
          replacedBySeriesEdit={replacedBySeriesEdit}
          onSaved={(saved) => handlePlanSaved(editing.route, saved)}
          onCancel={() => closeEditor(route === null ? writeButtonRef : editButtonRef)}
        >
          {hasChoice && editing.route !== null && (
            <p className="text-muted-foreground -mt-4 text-sm">Editing {editing.route.name}</p>
          )}
        </PlanEditor>
        {liveRegion}
      </div>
    )
  }

  return (
    // `relative` keeps the sr-only live region from escaping into the scroller.
    // `data-page-fill` (globals.css) stretches the page to main's height (every
    // ancestor up to the content wrapper flexes, whatever the reveal wrapper adds),
    // so the bar's `mt-auto` rests it on main's bottom edge however short the plan is.
    <div data-page-fill className="relative">
      <div
        className={cn(
          'mx-auto w-full max-w-2xl space-y-6 pb-6 lg:max-w-5xl',
          // The fab lifts above the bar, so only a page with a bar pads for it;
          // without one the shell's own md:pb-24 already clears the fab.
          showBar && 'md:pb-(--fab-clearance)',
        )}
      >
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

        <DayCheckInAnswer checkIn={checkIn} />

        {hasChoice && (
          <div className="space-y-2">
            <ToggleGroup
              type="single"
              role="radiogroup"
              aria-label="Route"
              aria-describedby={helpId}
              variant="outline"
              size="lg"
              value={routeId}
              onValueChange={chooseRoute}
              className="flex-wrap justify-start"
            >
              {plan.routes.map((r) => (
                <ToggleGroupItem key={r.id} value={r.id} className="px-3">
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
            description="Write one here or ask Cy, with the exercises and how much of each."
            className="border-border rounded-xl border border-dashed"
            action={
              <>
                <Button ref={writeButtonRef} type="button" onClick={openEditor}>
                  Write a plan
                </Button>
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
          <section aria-labelledby={`${baseId}-plan`} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id={`${baseId}-plan`} className="text-lg font-semibold">
                Plan
              </h2>
              <div className="flex items-center gap-2">
                {canCheckIn && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-11 px-3"
                    onClick={() => skipSession(route)}
                  >
                    Skip session
                  </Button>
                )}
                <Button
                  ref={editButtonRef}
                  type="button"
                  variant="outline"
                  className="h-11 px-3"
                  onClick={openEditor}
                >
                  <Pencil aria-hidden="true" className={ICON_CLASS} />
                  Edit plan
                </Button>
                {timedItems.length > 0 && (
                  <Toggle
                    variant="outline"
                    size="lg"
                    className="px-3"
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
                )}
              </div>
            </div>
            <div className="lg:grid lg:grid-cols-2 lg:items-start lg:gap-6">
              <div className="space-y-4">
                <ol aria-label="Plan items" className="divide-border divide-y">
                  {route.items.map((item, index) => {
                    const { launcher, panel } = renderTimer(route, item, itemSegments[index]!)
                    // Plan ids are free text (may hold spaces), so DOM ids use the position.
                    const headingId = `${baseId}-item-${index}-name`
                    const open = detailItem?.id === item.id
                    return (
                      <li key={item.id} aria-labelledby={headingId} className="flex gap-3 py-3">
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground pt-0.5 font-mono text-sm tabular-nums"
                        >
                          {formatIndex(index)}
                        </span>
                        <div className="min-w-0 flex-1 space-y-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <h3 id={headingId} className="font-semibold break-words">
                                {item.name}
                              </h3>
                              {item.variant !== undefined && (
                                <p className="text-muted-foreground text-sm break-words">
                                  {item.variant}
                                </p>
                              )}
                              <p className="text-sm break-words">{formatDose(item.dose)}</p>
                            </div>
                            {launcher}
                          </div>
                          {hasDetails(item, canCheckIn) && (
                            <div className="flex flex-wrap items-center gap-2">
                              {canCheckIn && (
                                <CheckInResultChoice
                                  itemName={item.name}
                                  status={draftFor(route, item).status}
                                  describedBy={save.error?.itemId === item.id ? errorId : undefined}
                                  onChange={(status) =>
                                    changeItem(route, item.id, {
                                      ...draftFor(route, item),
                                      status,
                                    })
                                  }
                                />
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-11"
                                // Starts with the visible word, so voice control still matches it.
                                aria-label={`Details, ${item.name}`}
                                aria-expanded={open}
                                aria-controls={open ? detailId : undefined}
                                onClick={() => setOpenDetail(open ? null : item.id)}
                              >
                                Details
                                <ChevronDown
                                  aria-hidden="true"
                                  className={cn(
                                    ICON_CLASS,
                                    'transition-transform motion-reduce:transition-none',
                                    open && 'rotate-180',
                                  )}
                                />
                              </Button>
                            </div>
                          )}
                          {panel}
                          {open && !isWide && (
                            <ItemDetail
                              id={detailId}
                              item={item}
                              showName={false}
                              checkIn={
                                canCheckIn
                                  ? {
                                      draft: draftFor(route, item),
                                      fieldId: `${baseId}-item-${index}`,
                                      onChange: (draft) => changeItem(route, item.id, draft),
                                    }
                                  : null
                              }
                            />
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ol>
                {canCheckIn && (
                  <CheckInMeasureFields
                    fields={measureFields}
                    drafts={measureDrafts}
                    idPrefix={`${baseId}-goal`}
                    invalidId={save.error?.measureId ?? null}
                    describedBy={errorId}
                    onChange={changeMeasure}
                  />
                )}
                {!canCheckIn && <p className="text-muted-foreground text-sm">{NO_TIME_LINE}</p>}
                <p className="text-muted-foreground text-sm">{MEDICAL_LINE}</p>
              </div>
              {isWide && firstWithDetails !== undefined && (
                // Sticky, so a row far down the list opens its details in view.
                // Keyed by the item, so another item starts at the top.
                <div
                  key={detailItem?.id}
                  role="region"
                  aria-label={DETAILS_COLUMN_LABEL}
                  ref={detailsRef}
                  tabIndex={detailsScroll ? 0 : undefined}
                  className={DETAILS_COLUMN_CLASS}
                >
                  {detailItem === null ? (
                    <p className="text-muted-foreground text-sm">{DETAILS_HINT}</p>
                  ) : (
                    <ItemDetail
                      id={detailId}
                      item={detailItem}
                      showName
                      checkIn={
                        canCheckIn
                          ? {
                              draft: draftFor(route, detailItem),
                              // Plan ids are free text, so the DOM id uses the position.
                              fieldId: `${baseId}-item-${route.items.indexOf(detailItem)}`,
                              onChange: (draft) => changeItem(route, detailItem.id, draft),
                            }
                          : null
                      }
                    />
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {showBar && (
        // The bar cancels the shell's md:pb-24 and the Cy fab lifts above it, so
        // from md the fab clearance is the plan's end padding, above the bar.
        <StickyActionBar label="Session actions" className="mt-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center gap-x-3 gap-y-2 lg:max-w-5xl">
            {timedItems.length > 0 && (
              <Button
                type="button"
                size="lg"
                className="flex-1 px-4 sm:flex-none"
                onClick={() => openItemTimer(timedItems[0]!)}
              >
                <Play aria-hidden="true" className={ICON_CLASS} />
                Start session
              </Button>
            )}
            {canCheckIn && (
              <>
                <Button
                  type="button"
                  size="lg"
                  variant={timedItems.length > 0 ? 'outline' : 'default'}
                  className="flex-1 px-4 sm:flex-none"
                  aria-disabled={save.pending}
                  onClick={save.save}
                >
                  <Check aria-hidden="true" className={ICON_CLASS} />
                  Save check-in
                </Button>
                <p aria-live="polite" className="w-full text-sm sm:w-auto">
                  <SaveStatus
                    pending={save.pending}
                    saved={
                      cleanRoute === route.id &&
                      !measureDraftsDirty(measureFields, measureDrafts, savedMeasures)
                    }
                  />
                </p>
                {/* Always mounted so it is a live region before text arrives; the text sits in a
                    span keyed by a counter, so the same message twice is a new node, announced again. */}
                <p
                  id={errorId}
                  role="alert"
                  className="text-destructive-text w-full text-sm empty:hidden"
                >
                  {save.error !== null && <span key={save.error.id}>{save.error.text}</span>}
                </p>
              </>
            )}
          </div>
        </StickyActionBar>
      )}
      {liveRegion}
    </div>
  )
}
