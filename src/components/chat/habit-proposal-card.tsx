'use client'
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/lib/ui'
import { createSeries } from '@/server/actions/series'
import { useProposalWhen } from '@/components/chat/clock-setting'
import { ProposalCardShell, type ChatAppendMessage } from '@/components/chat/proposal-card-shell'
import {
  fixedWarning,
  formatWeekdays,
  minutesSinceMidnight,
  seriesSlotFields,
  seriesUntil,
  type SeriesSlotFields,
} from '@/components/chat/proposal-series'
import { useWeekEvents, type DayLookup } from '@/components/chat/use-day-events'
import { MEDICAL_LINE, ReadOnlyPlan } from '@/components/sessions/read-only-plan'
import { habitCardSummary } from '@/lib/chat/card-signal'
import { localDayRange } from '@/lib/chat/day-range'
import { summarizeDetailBlock } from '@/lib/chat/detail-summary'
import type { HabitProposal, HabitProposalSession } from '@/lib/chat/habit-proposal'
import type { CardOutcome } from '@/lib/chat/pending-proposals'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'
import { WEEKDAY_ORDER, type DayOfWeek } from '@/lib/chat/weekdays'
import { findExerciseBlock, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { cn } from '@/lib/utils'

const CHECKING_WEEK_TEXT = 'Checking your week…'
const SHOW_PLAN_TEXT = 'Show plan'

interface HabitDayVariant {
  readonly weekday: number
  readonly title?: string
  readonly startMinutes?: number
  readonly durationMin?: number
  readonly details?: readonly DetailBlock[]
}

interface HabitSeriesInput extends SeriesSlotFields {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly tracked: true
  readonly weeklyTarget: number
  readonly freq: 'weekly'
  readonly weekdays: readonly number[]
  readonly details?: readonly DetailBlock[]
  readonly dayVariants?: readonly HabitDayVariant[]
  readonly detailsFollowSetting: boolean
  readonly until: Date | null
}

function weekdayOf(session: HabitProposalSession): number {
  return WEEKDAY_ORDER.indexOf(session.day)
}

/** What `session` does differently from the first one, or null when nothing. */
function dayVariant(
  session: HabitProposalSession,
  base: HabitProposalSession,
): HabitDayVariant | null {
  const details = session.details ?? []
  const differs = {
    // The series keeps the habit's title, so a session's own always goes with its day.
    ...(session.title !== undefined && { title: session.title }),
    ...(session.start !== base.start && { startMinutes: minutesSinceMidnight(session.start) }),
    ...(session.minutes !== base.minutes && { durationMin: session.minutes }),
    // An empty list says "none": a day that leaves the key out gets the first day's blocks.
    ...(JSON.stringify(details) !== JSON.stringify(base.details ?? []) && { details }),
  }
  return Object.keys(differs).length === 0 ? null : { weekday: weekdayOf(session), ...differs }
}

/**
 * The tracked series the habit becomes. No `visibility`: the action falls back
 * to the account default, and it does the same for the blocks unless their
 * sharing was asked for. In one time zone the same proposal and id always give
 * the same input, which is what lets the server answer a repeated Confirm with
 * the stored series. After a move to another zone a repeat is refused instead;
 * it never makes a second habit.
 */
function habitSeriesInput(proposal: HabitProposal, id: string): HabitSeriesInput {
  const { title, description, weeks, weeklyTarget, sharingAsked, sessions } = proposal
  const base = sessions[0]!
  const variants = sessions
    .map((session) => dayVariant(session, base))
    .filter((variant) => variant !== null)
    .sort((a, b) => a.weekday - b.weekday)
  return {
    id,
    title,
    ...(description !== undefined && { description }),
    tracked: true,
    weeklyTarget,
    freq: 'weekly',
    weekdays: sessions.map(weekdayOf).sort((a, b) => a - b),
    ...(base.details !== undefined && { details: base.details }),
    ...(variants.length > 0 && { dayVariants: variants }),
    detailsFollowSetting: !sharingAsked,
    ...seriesSlotFields(base.date, base.start, base.minutes),
    until: seriesUntil(base.date, 'weekly', weeks),
  }
}

/** The fixed events any session of the first week meets, each title once. */
function weekWarning(sessions: HabitProposal['sessions'], lookup: DayLookup): string | null {
  if (lookup.status !== 'ready') return null
  const met = sessions.flatMap((session) =>
    overlapsFixed(session, lookup.events, localDayRange(session.date)),
  )
  return fixedWarning([...new Map(met.map((event) => [event.title, event])).values()])
}

interface PlanDisclosureProps {
  readonly habitTitle: string
  readonly day: DayOfWeek
  readonly plan: SessionPlan
}

function PlanDisclosure({ habitTitle, day, plan }: PlanDisclosureProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const regionId = React.useId()
  return (
    <div className="mt-0.5">
      <Button
        variant="ghost"
        size="sm"
        // Starts with the visible text, so voice control still matches it.
        aria-label={`${SHOW_PLAN_TEXT}: ${day}, ${habitTitle}`}
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen(!open)}
        // The margin takes back the padding and the icon's own, so the arrow
        // starts level with the lines above.
        className="-ml-4 h-auto min-h-6"
      >
        <ChevronDown aria-hidden="true" className={cn('h-4 w-4 shrink-0', open && 'rotate-180')} />
        {SHOW_PLAN_TEXT}
      </Button>
      <div id={regionId} hidden={!open} className="my-2">
        {open && <ReadOnlyPlan plan={plan} medicalLine={false} />}
      </div>
    </div>
  )
}

interface SessionRowProps {
  readonly habitTitle: string
  readonly session: HabitProposalSession
}

function SessionRow({ habitTitle, session }: SessionRowProps): React.JSX.Element {
  const when = useProposalWhen()
  const { day, date, start, end, title, details = [] } = session
  const exercise = findExerciseBlock(details)
  return (
    <li className="break-words">
      {/* The small, muted text stops here, so the open plan keeps its own sizes. */}
      <div className="text-muted-foreground text-xs">
        <p className="text-card-foreground">{`${when.day(date)} · ${when.times(start, end)}`}</p>
        {title !== undefined && <p className="mt-0.5">{title}</p>}
        {details.map((block) => (
          <p key={block.id} className="mt-0.5">
            {summarizeDetailBlock(block)}
          </p>
        ))}
      </div>
      {exercise && <PlanDisclosure habitTitle={habitTitle} day={day} plan={exercise.plan} />}
    </li>
  )
}

export interface HabitProposalCardProps {
  readonly proposal: HabitProposal
  /** The id its series is made under: the same on Retry and on the card carried to /chat. */
  readonly seriesId: string
  readonly outcome?: CardOutcome
  readonly onConfirmed: () => void
  readonly onDenied: () => void
  readonly append?: (message: ChatAppendMessage) => void
}

/** The habit Cy proposed. Confirm creates one tracked series; nothing is written before it. */
export function HabitProposalCard({
  proposal,
  seriesId,
  outcome,
  onConfirmed,
  onDenied,
  append,
}: HabitProposalCardProps): React.JSX.Element {
  const { title, description, date, weeks, weeklyTarget, sessions } = proposal
  // Sessions come in date order, so seven days from the first hold them all.
  // A card restored as decided has nothing left to check.
  const lookup = useWeekEvents(sessions[0]!.date, outcome === undefined)
  const when = useProposalWhen()
  const hasPlan = sessions.some(({ details = [] }) => findExerciseBlock(details) !== null)
  return (
    <ProposalCardShell
      title={title}
      summary={habitCardSummary(proposal)}
      heading={
        <>
          <h2 className="text-card-foreground text-sm font-medium break-words">{title}</h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {`Habit · ${formatWeekdays(sessions.map(({ day }) => day))} · ${weeklyTarget}\u00a0a\u00a0week`}
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {`Starts ${when.day(date)}${weeks === undefined ? '' : ` · ${weeks}\u00a0weeks`}`}
          </p>
          {description && (
            <p className="text-muted-foreground mt-1 text-xs break-words">{description}</p>
          )}
        </>
      }
      checking={lookup.status === 'loading'}
      checkingText={CHECKING_WEEK_TEXT}
      overlapWarning={weekWarning(sessions, lookup)}
      failureText="Couldn't create the habit. Try again."
      outcome={outcome}
      cardKey={seriesId}
      write={() => createSeries(habitSeriesInput(proposal, seriesId))}
      onConfirmed={onConfirmed}
      onDenied={onDenied}
      append={append}
    >
      <ul className="space-y-2">
        {sessions.map((session) => (
          <SessionRow key={session.day} habitTitle={title} session={session} />
        ))}
      </ul>
      {hasPlan && <p className="text-muted-foreground mt-3 text-xs">{MEDICAL_LINE}</p>}
    </ProposalCardShell>
  )
}
