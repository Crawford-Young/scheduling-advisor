'use client'
import * as React from 'react'
import { ScheduleSuggestion } from '@/components/cards/schedule-suggestion'
import { ReflectionCard } from '@/components/cards/reflection-card'
import { LifeBalanceView } from '@/components/cards/life-balance-view'
import { ActionConfirmCard, type ActionConfirmOutcome } from '@/components/chat/action-confirm-card'
import {
  EventProposalCard,
  type ChatAppendMessage,
  type RecurrenceFrequency,
} from '@/components/chat/event-proposal-card'
import { HabitProposalCard } from '@/components/chat/habit-proposal-card'
import { DayProposalPreview } from '@/components/chat/day-proposal-preview'
import { useDayEvents } from '@/components/chat/use-day-events'
import {
  CheckInProposalCard,
  type CheckInProposalCardProps,
} from '@/components/chat/check-in-proposal-card'
import { useUse24h } from '@/components/chat/clock-setting'
import { MeasureProposalCard } from '@/components/chat/measure-proposal-card'
import { PlanChangeCard, type PlanChangeCardProps } from '@/components/chat/plan-change-card'
import {
  HABIT_PROPOSAL_TOOL_NAME,
  MEASURE_PROPOSAL_TOOL_NAME,
  rendersToolResult,
  type DrawnCardToolName,
} from '@/components/chat/drawn-tool-results'
import { actionCardSummary, confirmLine, confirmedLine, denyLine } from '@/lib/chat/card-signal'
import { CHECK_IN_PROPOSAL_TOOL_NAME, parseCheckInProposal } from '@/lib/chat/check-in-proposal'
import { parseHabitProposal, type HabitProposal } from '@/lib/chat/habit-proposal'
import { PLAN_CHANGE_TOOL_NAME, parsePlanChangeProposal } from '@/lib/chat/plan-change'
import { SERIES_CHANGE_TOOL_NAME, parseSeriesChangeProposal } from '@/lib/chat/series-change'
import type { CardOutcome, PendingHabit, PendingWalkCard } from '@/lib/chat/pending-proposals'
import { parseMeasureProposal } from '@/lib/chat/measure-proposal'
import { useActionCardBatch } from '@/components/chat/action-card-batch'
import { makeProposedAction } from '@/components/chat/proposed-action'
import { SeriesChangesResult } from '@/components/chat/series-change-card'
import type { DayOfWeek } from '@/lib/chat/weekdays'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { ActivityCard, type CalendarEvent as LibraryCalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from '@/components/calendar/client-week-calendar'

type ActivityType = 'task' | 'goal' | 'habit'
type ActivityStatus = 'pending' | 'in_progress' | 'completed'

/** Chat tool results are read-only previews — ActivityCard with a detail slot, no actions. */
function detailLine(text: string): React.JSX.Element {
  return <span className="text-muted-foreground text-xs">{text}</span>
}

interface ChatTaskCardProps {
  readonly title: string
  readonly type: ActivityType
  readonly status: ActivityStatus
  readonly nextSlot?: string | null
}

function ChatTaskCard({ title, type, status, nextSlot }: ChatTaskCardProps): React.JSX.Element {
  return (
    <ActivityCard
      title={title}
      type={type}
      status={status}
      visibility="only_me"
      detail={nextSlot ? detailLine(`Next: ${nextSlot}`) : undefined}
    />
  )
}

interface ChatHabitCardProps {
  readonly title: string
  readonly status: ActivityStatus
  readonly streak: number
}

function ChatHabitCard({ title, status, streak }: ChatHabitCardProps): React.JSX.Element {
  return (
    <ActivityCard title={title} type="habit" status={status} streak={streak} visibility="only_me" />
  )
}

interface ChatGoalCardProps {
  readonly title: string
  readonly status: ActivityStatus
  readonly targetDate?: string | null
}

function ChatGoalCard({ title, status, targetDate }: ChatGoalCardProps): React.JSX.Element {
  return (
    <ActivityCard
      title={title}
      type="goal"
      status={status}
      visibility="only_me"
      detail={targetDate ? detailLine(`Target: ${targetDate}`) : undefined}
    />
  )
}

export interface AppEvent {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly end: string
  readonly type: 'calendar' | 'task' | 'goal' | 'habit'
}

function toLibraryColor(type: string): LibraryCalendarEvent['color'] {
  if (type === 'task') return 'blue'
  if (type === 'goal') return 'amber'
  if (type === 'habit') return 'green'
  return 'default'
}

function toLibraryEvent(e: AppEvent): LibraryCalendarEvent {
  return { id: e.id, title: e.title, start: e.start, end: e.end, color: toLibraryColor(e.type) }
}

interface WeekCalendarProps {
  readonly weekStart?: string
  readonly events?: readonly AppEvent[]
}

interface WeekCalendarResultProps {
  readonly weekStart: string
  readonly events?: readonly AppEvent[]
  readonly onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
}

/**
 * Reports the week to the schedule column from an effect: calling the parent's
 * setState while rendering looped forever once a parent stored the result. The
 * callback is read through a ref so only a new week or event list re-reports.
 */
function WeekCalendarResult({
  weekStart,
  events,
  onScheduleUpdate,
}: WeekCalendarResultProps): React.JSX.Element {
  const latest = React.useRef(onScheduleUpdate)
  React.useEffect(() => {
    latest.current = onScheduleUpdate
  })
  React.useEffect(() => {
    latest.current?.(weekStart, events ?? [])
  }, [weekStart, events])
  return <WeekCalendarRenderer weekStart={weekStart} events={events} />
}

function WeekCalendarRenderer({ weekStart, events = [] }: WeekCalendarProps): React.JSX.Element {
  const use24h = useUse24h()
  return (
    <ClientWeekCalendar
      defaultWeekStart={weekStart}
      events={events.map(toLibraryEvent)}
      use24h={use24h}
    />
  )
}

// Keyed exactly by DRAWN_CARD_TOOL_NAMES: a card added on one side only fails to compile.
const componentMap = {
  showTaskCard: ChatTaskCard,
  showHabitCard: ChatHabitCard,
  showGoalCard: ChatGoalCard,
  showScheduleSuggestion: ScheduleSuggestion,
  showReflectionCard: ReflectionCard,
  showLifeBalance: LifeBalanceView,
} as const satisfies Record<DrawnCardToolName, unknown>

/** A calendar event Cy proposed via `proposeEvent`, surfaced on card mount. */
export interface EventProposal {
  readonly toolCallId: string
  readonly title: string
  readonly date: string
  readonly start: string
  readonly end: string
  // Carried across the popup → /chat expand handoff so the re-rendered card keeps
  // its description line at parity with the popup.
  readonly description?: string
  // Present when Cy proposed a recurring series (a single call). The right-panel
  // ghost still renders the anchor day only (v1); the confirmed occurrences land
  // from real rows after the createEvents fan-out.
  readonly recurrence?: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
  readonly recurrenceCount?: number
  // Present when Cy built the proposal from one of the person's templates
  // (cybond-specs#45): its blocks (fresh ids), colour and name ride the card.
  readonly details?: readonly DetailBlock[]
  readonly color?: string | null
  readonly templateName?: string
  /** The id its event or series is made under: a Confirm sent again meets the first one's row. */
  readonly createId?: string
}

/** The calendar row created when an event proposal is confirmed. */
export interface CreatedEvent {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly end: string
}

interface ProposeEventResultProps {
  readonly toolCallId: string
  /** Set for a card carried from an earlier surface: the id its first Confirm was sent under. */
  readonly createId?: string
  /** Set on a card decided before its chat was left and opened again. */
  readonly outcome?: CardOutcome
  readonly result: {
    readonly title: string
    readonly date: string
    readonly start: string
    readonly end: string
    readonly description?: string
    readonly recurrence?: RecurrenceFrequency
    readonly recurrenceDays?: readonly DayOfWeek[]
    readonly recurrenceCount?: number
    readonly details?: readonly DetailBlock[]
    readonly color?: string | null
    readonly templateName?: string
  }
  readonly append?: (message: ChatAppendMessage) => void
  readonly onEventProposed?: (proposal: EventProposal) => void
  readonly onEventResolved?: (
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ) => void
  // Popup-only: slot a DayProposalPreview under the card so the proposal is seen
  // in the context of the day. The full-page surface renders its own right-panel
  // preview instead, so it leaves this unset.
  readonly inlineDayPreview?: boolean
}

/**
 * Wraps `EventProposalCard` so the mount-time `onEventProposed` notification and
 * the `onEventResolved` mapping live where the `toolCallId` is known. The effect
 * fires once on mount (never during render — unlike the legacy `onScheduleUpdate`
 * render-time call below, which is not the pattern to copy). Local `previewState`
 * mirrors the card's internal resolution (ghost → confirmed on confirm, ghost →
 * removed on deny) to drive the slotted `DayProposalPreview`. The proposal's
 * local day is looked up ONCE here (`useDayEvents`) and shared by the card's
 * fixed-event check and the preview (cybond-specs#9); the preview shows only
 * once that lookup succeeded.
 */
export function ProposeEventResult({
  toolCallId,
  result,
  createId: carriedId,
  outcome,
  append,
  onEventProposed,
  onEventResolved,
  inlineDayPreview,
}: ProposeEventResultProps): React.JSX.Element {
  const {
    title,
    date,
    start,
    end,
    description,
    recurrence,
    recurrenceDays,
    recurrenceCount,
    details,
    color,
    templateName,
  } = result
  const [createId] = React.useState(() => carriedId ?? crypto.randomUUID())
  const [previewState, setPreviewState] = React.useState<'ghost' | 'confirmed' | 'removed'>('ghost')
  // A card restored as decided has no day to check or preview: its event can
  // have been moved or deleted since.
  const { range: dayRange, lookup: dayLookup } = useDayEvents(date, outcome === undefined)
  React.useEffect(() => {
    // A decided card is no proposal: no ghost, nothing to resolve.
    if (outcome !== undefined) return
    onEventProposed?.({
      toolCallId,
      title,
      date,
      start,
      end,
      description,
      recurrence,
      recurrenceDays,
      recurrenceCount,
      details,
      color,
      templateName,
      createId,
    })
    // Fire once on mount with the proposal identity; deps intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <EventProposalCard
      createId={createId}
      title={title}
      date={date}
      start={start}
      end={end}
      description={description}
      recurrence={recurrence}
      recurrenceDays={recurrenceDays}
      recurrenceCount={recurrenceCount}
      details={details}
      color={color}
      templateName={templateName}
      outcome={outcome}
      append={append}
      dayRange={dayRange}
      dayLookup={dayLookup}
      onConfirmed={(created) => {
        setPreviewState('confirmed')
        onEventResolved?.(toolCallId, 'confirmed', created)
      }}
      onDenied={() => {
        setPreviewState('removed')
        onEventResolved?.(toolCallId, 'denied')
      }}
      preview={
        inlineDayPreview && dayLookup.status === 'ready' ? (
          <DayProposalPreview
            range={dayRange}
            events={dayLookup.events}
            proposal={{ title, start, end }}
            state={previewState}
            recurrence={recurrence}
          />
        ) : undefined
      }
    />
  )
}

interface ProposeHabitResultProps {
  readonly toolCallId: string
  readonly proposal: HabitProposal
  /** Set on a card carried from the popup; a new card makes its own. */
  readonly seriesId?: string
  readonly outcome?: CardOutcome
  readonly append?: (message: ChatAppendMessage) => void
  readonly onHabitProposed?: (habit: PendingHabit) => void
  readonly onEventResolved?: (toolCallId: string, outcome: 'confirmed' | 'denied') => void
}

/** `HabitProposalCard` with the id of its series, reported once so the popup can carry both. */
export function ProposeHabitResult({
  toolCallId,
  proposal,
  seriesId: carriedId,
  outcome,
  append,
  onHabitProposed,
  onEventResolved,
}: ProposeHabitResultProps): React.JSX.Element {
  const [seriesId] = React.useState(() => carriedId ?? crypto.randomUUID())
  React.useEffect(() => {
    if (outcome === undefined) onHabitProposed?.({ toolCallId, seriesId, proposal })
    // Fire once on mount, like the event proposal above; deps intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <HabitProposalCard
      proposal={proposal}
      seriesId={seriesId}
      outcome={outcome}
      append={append}
      onConfirmed={() => onEventResolved?.(toolCallId, 'confirmed')}
      onDenied={() => onEventResolved?.(toolCallId, 'denied')}
    />
  )
}

/** How a walk-through's chat keeps its cards. */
export interface WalkCardCallbacks {
  readonly onWalkCardProposed?: (card: PendingWalkCard) => void
  readonly onWalkCardDecided?: (toolCallId: string, outcome: CardOutcome) => void
}

/** Tells the chat of a walk card once, while it is undecided. */
function useWalkCardProposed(
  card: PendingWalkCard,
  outcome: CardOutcome | undefined,
  onProposed: WalkCardCallbacks['onWalkCardProposed'],
): void {
  React.useEffect(() => {
    if (outcome === undefined) onProposed?.(card)
    // Fire once on mount, like the cards above; deps intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

interface ProposeCheckInResultProps
  extends Omit<CheckInProposalCardProps, 'onDecided'>, WalkCardCallbacks {
  readonly toolCallId: string
}

/** `CheckInProposalCard`, reported once while undecided so its chat can keep it. */
export function ProposeCheckInResult({
  toolCallId,
  onWalkCardProposed,
  onWalkCardDecided,
  ...card
}: ProposeCheckInResultProps): React.JSX.Element {
  useWalkCardProposed({ toolCallId, checkIn: card.proposal }, card.outcome, onWalkCardProposed)
  return (
    <CheckInProposalCard
      {...card}
      cardKey={toolCallId}
      onDecided={(outcome) => onWalkCardDecided?.(toolCallId, outcome)}
    />
  )
}

interface ProposePlanChangeResultProps
  extends Omit<PlanChangeCardProps, 'onDecided'>, WalkCardCallbacks {
  readonly toolCallId: string
}

/** `PlanChangeCard`, reported once while undecided so its chat can keep it. */
export function ProposePlanChangeResult({
  toolCallId,
  onWalkCardProposed,
  onWalkCardDecided,
  ...card
}: ProposePlanChangeResultProps): React.JSX.Element {
  useWalkCardProposed({ toolCallId, planChange: card.proposal }, card.outcome, onWalkCardProposed)
  return (
    <PlanChangeCard
      {...card}
      cardKey={toolCallId}
      onDecided={(outcome) => onWalkCardDecided?.(toolCallId, outcome)}
    />
  )
}

interface ProposeActionResultProps {
  readonly toolCallId: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly result: any
  readonly append?: (message: ChatAppendMessage) => void
  readonly onItemConfirmed?: ToolResultRendererProps['onItemConfirmed']
}

/**
 * A `proposeAction` card. A versioned card makes its change itself
 * (cybond-specs#52) and, inside a message's batch, joins its "Confirm all"
 * (cybond-specs#50); a legacy card sends the line the model acts on.
 */
function ProposeActionResult({
  toolCallId,
  result,
  append,
  onItemConfirmed,
}: ProposeActionResultProps): React.JSX.Element {
  const batch = useActionCardBatch()
  const batchJoin = batch?.join
  const versioned = typeof result.version === 'string'
  const join = React.useMemo(
    () =>
      batchJoin === undefined || !versioned
        ? undefined
        : (settle: (outcome: ActionConfirmOutcome) => void) =>
            batchJoin(toolCallId, result, settle),
    [batchJoin, versioned, toolCallId, result],
  )
  const summary = actionCardSummary(result)
  return (
    <ActionConfirmCard
      action={result.action}
      entityType={result.entityType}
      date={result.date}
      time={result.time}
      detail={result.detail}
      bulk={
        join === undefined
          ? undefined
          : { join, busy: batch?.busy === true, saving: batch?.saving.has(toolCallId) === true }
      }
      onConfirm={async () => {
        if (versioned) {
          const outcome = await makeProposedAction(result)
          if (outcome !== 'done') return outcome
          append?.({ role: 'user', content: confirmedLine(summary) })
        } else {
          // A card from before cybond-specs#52 carries no version: the
          // model makes the change its line names.
          append?.({ role: 'user', content: confirmLine(summary) })
        }
        onItemConfirmed?.(result.action, result.entityType, result.date, result.time)
        return 'done'
      }}
      onDeny={(reason: string) => {
        append?.({ role: 'user', content: denyLine(summary, reason), reason })
      }}
    />
  )
}

interface ProposeChangesResultProps extends Omit<ProposeActionResultProps, 'result'> {
  readonly result: { readonly cards: readonly unknown[]; readonly notes: readonly string[] }
}

/**
 * The cards of one `proposeChanges` call (cybond-specs#60): a `proposeAction`
 * card per change, each joining the message's "Confirm all" under its own
 * key, then a line for each note on what was left out.
 */
function ProposeChangesResult({
  toolCallId,
  result,
  append,
  onItemConfirmed,
}: ProposeChangesResultProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      {result.cards.map((card, index) => (
        <ProposeActionResult
          key={index}
          toolCallId={`${toolCallId}:${index}`}
          result={card}
          append={append}
          onItemConfirmed={onItemConfirmed}
        />
      ))}
      {result.notes.map((note, index) => (
        <p key={index} className="text-muted-foreground text-xs">
          {note}
        </p>
      ))}
    </div>
  )
}

/**
 * The subset of an ai@7 `output-available` tool UI part the renderer dispatches
 * on. The panel derives `toolName` via `getToolName` (stripping the `tool-`
 * prefix) and `result` from the part's `output` before handing one of these in,
 * so the renderer stays decoupled from the AI-SDK part union.
 */
export interface ToolResultPart {
  readonly toolCallId: string
  readonly toolName: string
  readonly result: unknown
}

export interface ToolResultRendererProps extends WalkCardCallbacks {
  readonly toolInvocation: ToolResultPart
  readonly append?: (message: ChatAppendMessage) => void
  readonly onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
  readonly onItemConfirmed?: (
    action: string,
    entityType: 'habit' | 'goal' | 'event',
    date?: string,
    time?: string,
  ) => void
  readonly onHabitProposed?: (habit: PendingHabit) => void
  readonly onEventProposed?: (proposal: EventProposal) => void
  readonly onEventResolved?: (
    toolCallId: string,
    outcome: 'confirmed' | 'denied',
    created?: CreatedEvent,
  ) => void
  readonly inlineDayPreview?: boolean
}

export function ToolResultRenderer({
  toolInvocation,
  append,
  onScheduleUpdate,
  onItemConfirmed,
  onHabitProposed,
  onWalkCardProposed,
  onWalkCardDecided,
  onEventProposed,
  onEventResolved,
  inlineDayPreview,
}: ToolResultRendererProps): React.JSX.Element | null {
  if (toolInvocation.toolName === MEASURE_PROPOSAL_TOOL_NAME) {
    // Parsed, never cast: a tool error or any other shape draws nothing (the
    // predicate below reads the same parse), and the fields render as text.
    const proposal = parseMeasureProposal(toolInvocation.result)
    return proposal === null ? null : <MeasureProposalCard proposal={proposal} append={append} />
  }

  if (toolInvocation.toolName === CHECK_IN_PROPOSAL_TOOL_NAME) {
    const proposal = parseCheckInProposal(toolInvocation.result)
    return proposal === null ? null : (
      <ProposeCheckInResult
        toolCallId={toolInvocation.toolCallId}
        proposal={proposal}
        append={append}
        onWalkCardProposed={onWalkCardProposed}
        onWalkCardDecided={onWalkCardDecided}
      />
    )
  }

  if (toolInvocation.toolName === SERIES_CHANGE_TOOL_NAME) {
    const proposal = parseSeriesChangeProposal(toolInvocation.result)
    return proposal === null ? null : (
      <SeriesChangesResult
        toolCallId={toolInvocation.toolCallId}
        proposal={proposal}
        append={append}
        onItemConfirmed={onItemConfirmed}
      />
    )
  }

  if (toolInvocation.toolName === PLAN_CHANGE_TOOL_NAME) {
    const proposal = parsePlanChangeProposal(toolInvocation.result)
    return proposal === null ? null : (
      <ProposePlanChangeResult
        toolCallId={toolInvocation.toolCallId}
        proposal={proposal}
        append={append}
        onWalkCardProposed={onWalkCardProposed}
        onWalkCardDecided={onWalkCardDecided}
      />
    )
  }

  if (toolInvocation.toolName === HABIT_PROPOSAL_TOOL_NAME) {
    const proposal = parseHabitProposal(toolInvocation.result)
    return proposal === null ? null : (
      <ProposeHabitResult
        toolCallId={toolInvocation.toolCallId}
        proposal={proposal}
        append={append}
        onHabitProposed={onHabitProposed}
        onEventResolved={onEventResolved}
      />
    )
  }

  // The message list hides a row by the same predicate, so it gates here too.
  if (!rendersToolResult(toolInvocation.toolName, toolInvocation.result)) return null

  if (toolInvocation.toolName === 'showWeekCalendar') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = toolInvocation.result as any
    return (
      <WeekCalendarResult
        weekStart={result.weekStart}
        events={result.events}
        onScheduleUpdate={onScheduleUpdate}
      />
    )
  }

  if (toolInvocation.toolName === 'proposeAction') {
    return (
      <ProposeActionResult
        toolCallId={toolInvocation.toolCallId}
        result={toolInvocation.result}
        append={append}
        onItemConfirmed={onItemConfirmed}
      />
    )
  }

  if (toolInvocation.toolName === 'proposeChanges') {
    return (
      <ProposeChangesResult
        toolCallId={toolInvocation.toolCallId}
        result={toolInvocation.result as ProposeChangesResultProps['result']}
        append={append}
        onItemConfirmed={onItemConfirmed}
      />
    )
  }

  if (toolInvocation.toolName === 'proposeEvent') {
    const result = toolInvocation.result as ProposeEventResultProps['result']
    return (
      <ProposeEventResult
        toolCallId={toolInvocation.toolCallId}
        result={result}
        append={append}
        onEventProposed={onEventProposed}
        onEventResolved={onEventResolved}
        inlineDayPreview={inlineDayPreview}
      />
    )
  }

  // Every drawn tool not handled above is a card tool (the gate at the top).
  const Component = componentMap[toolInvocation.toolName as DrawnCardToolName]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return <Component {...(toolInvocation.result as any)} />
}
