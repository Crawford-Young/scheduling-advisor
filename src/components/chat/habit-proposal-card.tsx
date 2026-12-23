'use client'
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/lib/ui'
import { createSeries } from '@/server/actions/series'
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
import type { PreviewState } from '@/components/chat/day-proposal-preview'
import { WeekProposalPreview } from '@/components/chat/week-proposal-preview'
import { ReadOnlyPlan } from '@/components/sessions/read-only-plan'
import { habitCardSummary } from '@/lib/chat/card-signal'
import { localDayRange } from '@/lib/chat/day-range'
import { summarizeDetailBlock } from '@/lib/chat/detail-summary'
import type { HabitProposal, HabitProposalSession } from '@/lib/chat/habit-proposal'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'
import { WEEKDAY_ORDER, type DayOfWeek } from '@/lib/chat/weekdays'
import { findExerciseBlock, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { cn } from '@/lib/utils'

const CHECKING_WEEK_TEXT = 'Checking your week…'
/** One session reads well enough from its own line. */
const MIN_STRIP_SESSIONS = 2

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
 * to the account default. The same proposal and id always give the same input,
 * which is what lets the server answer a repeated Confirm with the stored series.
 */
function habitSeriesInput(proposal: HabitProposal, id: string): HabitSeriesInput {
  const { title, description, weeks, weeklyTarget, sessions } = proposal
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

interface PlanGroup {
  readonly days: readonly DayOfWeek[]
  readonly plan: SessionPlan
}

/** One entry per different plan, with every day it is for. */
function planGroups(sessions: HabitProposal['sessions']): readonly PlanGroup[] {
  const groups = new Map<string, PlanGroup>()
  for (const { day, details = [] } of sessions) {
    const block = findExerciseBlock(details)
    if (block === null) continue
    const key = JSON.stringify(block.plan)
    groups.set(key, { days: [...(groups.get(key)?.days ?? []), day], plan: block.plan })
  }
  return [...groups.values()]
}

interface PlanDisclosureProps extends PlanGroup {
  readonly habitTitle: string
}

function PlanDisclosure({ habitTitle, days, plan }: PlanDisclosureProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const regionId = React.useId()
  const label = `Show plan: ${formatWeekdays(days)}`
  return (
    <div>
      <Button
        variant="ghost"
        size="sm"
        // Starts with the visible text, so voice control still matches it.
        aria-label={`${label}, ${habitTitle}`}
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen(!open)}
        // The margin takes back the padding and the icon's own, so the arrow
        // starts level with the sessions above.
        className="-ml-4 h-auto min-h-6 max-w-full justify-start text-left whitespace-normal"
      >
        <ChevronDown aria-hidden="true" className={cn('h-4 w-4 shrink-0', open && 'rotate-180')} />
        {label}
      </Button>
      <div id={regionId} hidden={!open} className="my-2">
        {open && <ReadOnlyPlan plan={plan} />}
      </div>
    </div>
  )
}

function SessionRow({ session }: { readonly session: HabitProposalSession }): React.JSX.Element {
  const { day, date, start, end, title, details = [] } = session
  return (
    <li className="text-muted-foreground text-xs break-words">
      <p className="text-card-foreground">{`${day} ${date} · ${start}–${end}`}</p>
      {title !== undefined && <p className="mt-0.5">{title}</p>}
      {details.map((block) => (
        <p key={block.id} className="mt-0.5">
          {summarizeDetailBlock(block)}
        </p>
      ))}
    </li>
  )
}

export interface HabitProposalCardProps {
  readonly proposal: HabitProposal
  /** The id its series is made under: the same on Retry and on the card carried to /chat. */
  readonly seriesId: string
  readonly onConfirmed: () => void
  readonly onDenied: () => void
  readonly append?: (message: ChatAppendMessage) => void
}

/** The habit Cy proposed. Confirm creates one tracked series; nothing is written before it. */
export function HabitProposalCard({
  proposal,
  seriesId,
  onConfirmed,
  onDenied,
  append,
}: HabitProposalCardProps): React.JSX.Element {
  const { title, description, date, weeks, weeklyTarget, sessions } = proposal
  // Sessions come in date order, so seven days from the first hold them all.
  const lookup = useWeekEvents(sessions[0]!.date)
  const [preview, setPreview] = React.useState<PreviewState>('ghost')
  const plans = planGroups(sessions)

  function handleConfirmed(): void {
    setPreview('confirmed')
    onConfirmed()
  }

  function handleDenied(): void {
    setPreview('removed')
    onDenied()
  }

  return (
    <ProposalCardShell
      title={title}
      summary={habitCardSummary(proposal)}
      heading={
        <>
          <p className="text-card-foreground text-sm font-medium break-words">{title}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {`Habit · ${formatWeekdays(sessions.map(({ day }) => day))} · ${weeklyTarget}\u00a0a\u00a0week`}
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {`Starts ${date}${weeks === undefined ? '' : ` · ${weeks}\u00a0weeks`}`}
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
      write={() => createSeries(habitSeriesInput(proposal, seriesId))}
      onConfirmed={handleConfirmed}
      onDenied={handleDenied}
      append={append}
    >
      {sessions.length >= MIN_STRIP_SESSIONS && (
        <div className="mb-3">
          <WeekProposalPreview
            date={sessions[0]!.date}
            sessions={sessions}
            lookup={lookup}
            state={preview}
          />
        </div>
      )}
      <ul className="space-y-2">
        {sessions.map((session) => (
          <SessionRow key={session.day} session={session} />
        ))}
      </ul>
      {plans.length > 0 && (
        <div className="mt-2 space-y-1">
          {plans.map((group) => (
            <PlanDisclosure key={group.days[0]} habitTitle={proposal.title} {...group} />
          ))}
        </div>
      )}
    </ProposalCardShell>
  )
}
