import { z } from 'zod'
import { rendersToolResult } from '@/components/chat/drawn-tool-results'
import type { AnsweredChatCard, ApiChatCard } from '@/lib/api-v1/contract'
import { changeParts } from '@/lib/chat/action-card-view'
import {
  actionCardSummary,
  eventCardSummary,
  habitCardSummary,
  PROPOSED_PREFIX,
  type ActionCardFields,
} from '@/lib/chat/card-signal'
import { confirmInputSchema, type ConfirmChatActionInput } from '@/lib/chat/confirm-input'
import { summarizeDetailBlock } from '@/lib/chat/detail-summary'
import { parseHabitProposal, type HabitProposal } from '@/lib/chat/habit-proposal'
import { habitSeriesInput, type HabitSeriesInput } from '@/lib/chat/habit-series'
import { parseMeasureProposal } from '@/lib/chat/measure-proposal'
import { skippedProposalTime } from '@/lib/chat/proposal-date'
import { proposalLines } from '@/lib/chat/proposal-lines'
import {
  eventSeriesInput,
  formatWeekdays,
  oneOffEventInput,
  proposalDayLabel,
  proposalTimeLabel,
  recurrenceWords,
  type EventSeriesInput,
  type OneOffEventInput,
  type ProposalClock,
} from '@/lib/chat/proposal-series'
import { parseSeriesChangeProposal, seriesChangeHead } from '@/lib/chat/series-change'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import { formatLocalDate } from '@/lib/goals/view'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import { logMeasureEntrySchema } from '@/lib/schemas/goals'
import { namedZoneSchema } from '@/lib/schemas/local-date'
import { storable } from '@/lib/storable-text'

// Cy's cards for the app, both ways. Out: what a tool of the chat drew, in plain
// text, with the change itself as a `proposal` the app only keeps. Back: that
// proposal read from scratch, since anything can come in its place. Reads and
// writes nothing; the writes are in chat-confirm.ts.

const PART_SEPARATOR = ' · '

/** A card before it has its id. */
export type NewChatCard = Omit<ApiChatCard, 'id'>

/** What one tool of a turn gave, and how the person reads days and times. */
export interface ToolCard {
  readonly toolName: string
  readonly output: unknown
  /** The zone of the turn. */
  readonly timeZone: string
  readonly clock: ProposalClock
}

const NOTHING_REPLACED = { before: [], notes: [] }

// ── An event to add ───────────────────────────────────────────────────────────

/** The tool's own input rules, and what a template adds to its output. */
const eventProposalSchema = CHAT_TOOL_DEFINITIONS.proposeEvent.inputSchema
  .safeExtend({
    details: detailBlocksSchema.optional(),
    color: z.string().nullable().optional(),
    templateName: z.string().optional(),
  })
  .strict()

const sentEventSchema = eventProposalSchema.safeExtend({ timeZone: namedZoneSchema })

function eventCard({ output, timeZone, clock }: ToolCard): NewChatCard | null {
  const parsed = eventProposalSchema.safeParse(output)
  if (!parsed.success) return null
  const { title, date, start, end, description, templateName, recurrence } = parsed.data
  const lines = [
    proposalTimeLabel(date, start, end, timeZone, clock),
    recurrence &&
      recurrenceWords(recurrence, parsed.data.recurrenceDays, parsed.data.recurrenceCount),
    description,
    templateName && `From template: ${templateName}`,
  ]
  return {
    kind: 'add_event',
    action: 'add',
    title,
    ...NOTHING_REPLACED,
    lines: lines.filter((line): line is string => Boolean(line)),
    proposal: { ...parsed.data, timeZone },
  }
}

type SentEvent = z.infer<typeof sentEventSchema>

function eventSummary(event: Omit<SentEvent, 'timeZone'>): string {
  return eventCardSummary({ ...event, recurring: event.recurrence !== undefined })
}

function eventWrite(id: string, proposal: unknown): CardWrite | null {
  const parsed = sentEventSchema.safeParse(proposal)
  if (!parsed.success) return null
  const { recurrence, timeZone, ...event } = parsed.data
  const summary = eventSummary(parsed.data)
  if (recurrence !== undefined) {
    return {
      to: 'series',
      input: { id, ...eventSeriesInput({ ...event, recurrence }, timeZone) },
      summary,
    }
  }
  // It names no instant: saved, it would stand at another time than its card says.
  if (skippedProposalTime(timeZone, event) !== null) return null
  return { to: 'event', input: { id, ...oneOffEventInput(event, timeZone) }, summary }
}

// ── An event to change, move or delete ────────────────────────────────────────

const shownSchema = z.strictObject({
  action: z.string().regex(/^(?:Move|Change|Delete) /),
  date: z.string().optional(),
  time: z.string().optional(),
  detail: z.string().optional(),
})

const VERBS = { Move: 'move', Change: 'change', Delete: 'delete' } as const
/** How the detail of a card opens when the time changes: the time it was. */
const WAS = 'Was '
/** The day and the time of such an opening, which `updateCardView` joins with a space. */
const WAS_DAY = /^(\d{4}-\d{2}-\d{2}) /

function present(lines: readonly (string | undefined)[]): string {
  return lines.filter(Boolean).join(PART_SEPARATOR)
}

/** The line of the time an update replaces; none when it leaves the time alone. */
function replacedTime(detail: string | undefined): string[] {
  if (detail === undefined || !detail.startsWith(WAS)) return []
  const [was] = detail.slice(WAS.length).split(PART_SEPARATOR)
  return [was!.replace(WAS_DAY, `$1${PART_SEPARATOR}`)]
}

/** One card of `proposeAction`, or of the list `proposeChanges` gives. */
function changeCard(output: unknown, timeZone: string): NewChatCard | null {
  const { action, date, time, detail, ...rest } = output as ActionCardFields &
    Readonly<Record<string, unknown>>
  const shown = shownSchema.safeParse(JSON.parse(JSON.stringify({ action, date, time, detail })))
  const change = Object.entries(rest).filter(([key]) => key !== 'entityType')
  const parsed = confirmInputSchema.safeParse(Object.fromEntries(change))
  if (!shown.success || !parsed.success) return null
  const space = shown.data.action.indexOf(' ')
  const when = [present([date, time])].filter(Boolean)
  const deletes = parsed.data.operation === 'delete'
  return {
    kind: 'change_event',
    action: VERBS[shown.data.action.slice(0, space) as keyof typeof VERBS],
    title: shown.data.action.slice(space + 1),
    before: deletes ? when : replacedTime(detail),
    lines: parsed.data.operation === 'delete' ? [] : [...when, ...changeParts(parsed.data.changes)],
    notes: [],
    proposal: { ...parsed.data, timeZone, shown: shown.data },
  }
}

const sentChangeSchema = z
  .looseObject({ timeZone: namedZoneSchema, shown: shownSchema })
  .transform(({ timeZone, shown, ...change }) => ({ timeZone, shown, change }))

function changeWrite(proposal: unknown): CardWrite | null {
  const sent = sentChangeSchema.safeParse(proposal)
  if (!sent.success) return null
  const { timeZone, shown, change } = sent.data
  const parsed = confirmInputSchema.safeParse(change)
  if (!parsed.success) return null
  if (shown.action.startsWith('Delete ') !== (parsed.data.operation === 'delete')) return null
  return { to: 'change', proposal: parsed.data, timeZone, shown }
}

const changesOutputSchema = z.object({
  cards: z.array(z.unknown()),
  notes: z.array(z.string()),
})

/** Every card of one `proposeChanges` call; what the call left out goes under the last. */
function changeCards(tool: ToolCard): NewChatCard[] | null {
  const parsed = changesOutputSchema.safeParse(tool.output)
  if (!parsed.success) return null
  const { cards, notes } = parsed.data
  return cards.map((output, index) => ({
    ...(changeCard(output, tool.timeZone) ??
      otherCard({ ...tool, toolName: 'proposeAction', output })),
    notes: index === cards.length - 1 ? notes : [],
  }))
}

// ── A habit ───────────────────────────────────────────────────────────────────

function habitCard(habit: HabitProposal, { timeZone, clock }: ToolCard): NewChatCard {
  const { title, description, date, weeks, weeklyTarget, sessions } = habit
  const week = sessions.flatMap((session) => [
    present([
      proposalTimeLabel(session.date, session.start, session.end, timeZone, clock),
      session.title,
    ]),
    ...(session.details ?? []).map(summarizeDetailBlock),
  ])
  return {
    kind: 'habit',
    action: 'create',
    title,
    ...NOTHING_REPLACED,
    lines: [
      present([formatWeekdays(sessions.map(({ day }) => day)), `${weeklyTarget} a week`]),
      present([
        `Starts ${proposalDayLabel(date, timeZone, clock)}`,
        weeks === undefined ? undefined : `${weeks} weeks`,
      ]),
      ...(description ? [description] : []),
      ...week,
    ],
    proposal: { ...habit, timeZone },
  }
}

const sentHabitSchema = z
  .looseObject({ timeZone: namedZoneSchema })
  .transform(({ timeZone, ...habit }) => ({ timeZone, habit: parseHabitProposal(habit) }))

function habitWrite(id: string, proposal: unknown): CardWrite | null {
  const sent = sentHabitSchema.safeParse(proposal)
  if (!sent.success || sent.data.habit === null) return null
  const { habit, timeZone } = sent.data
  return {
    to: 'series',
    input: habitSeriesInput(habit, id, timeZone),
    summary: habitCardSummary(habit),
  }
}

// ── A measure entry ───────────────────────────────────────────────────────────

function measureCard({ output, timeZone }: ToolCard): NewChatCard {
  // The website draws no card for one it cannot read, so neither gets here.
  const entry = parseMeasureProposal(output)!
  // The name and the amount are read from the measure again when it is saved.
  const { measureName, amount, ...proposal } = entry
  return {
    kind: 'measure_entry',
    action: 'log',
    title: measureName,
    ...NOTHING_REPLACED,
    lines: [amount, formatLocalDate(entry.date)],
    proposal: { ...proposal, timeZone },
  }
}

const sentMeasureSchema = z
  .looseObject({
    timeZone: namedZoneSchema,
    source: z.never().optional(),
    note: z.never().optional(),
  })
  .transform(({ timeZone, ...entry }) => ({
    timeZone,
    entry: logMeasureEntrySchema.safeParse({ ...entry, source: 'cy' }),
  }))

function measureWrite(proposal: unknown): CardWrite | null {
  const sent = sentMeasureSchema.safeParse(proposal)
  if (!sent.success || !sent.data.entry.success) return null
  return { to: 'measure', entry: sent.data.entry.data, timeZone: sent.data.timeZone }
}

// ── A card the app has no kind for ────────────────────────────────────────────

const OTHER_TITLE = 'A card from Cy'

interface Words {
  readonly title: string
  readonly lines: readonly string[]
}

const weekWords = z
  .object({ events: z.array(z.object({ title: z.string() })) })
  .transform(({ events }): Words => ({
    title: 'Your week',
    lines: events.map(({ title }) => title),
  }))
const slotWords = z
  .object({ taskTitle: z.string(), slots: z.array(z.object({ label: z.string() })) })
  .transform(({ taskTitle, slots }): Words => ({
    title: taskTitle,
    lines: slots.map(({ label }) => label),
  }))
const balanceWords = z
  .object({ categories: z.array(z.object({ label: z.string(), minutes: z.number() })) })
  .transform(({ categories }): Words => ({
    title: 'Life balance',
    lines: categories.map(({ label, minutes }) => present([label, `${minutes} min`])),
  }))

const DRAWN_WORDS = new Map<string, z.ZodType<Words>>([
  ['showWeekCalendar', weekWords],
  ['showScheduleSuggestion', slotWords],
  ['showLifeBalance', balanceWords],
])

function wordsOf({ toolName, output }: ToolCard): Words {
  const drawn = DRAWN_WORDS.get(toolName)?.safeParse(output)
  if (drawn?.success) return drawn.data
  const [line] = proposalLines(toolName, output)
  return { title: line?.slice(PROPOSED_PREFIX.length) ?? OTHER_TITLE, lines: [] }
}

function cardToRead({ title, lines }: Words): NewChatCard {
  return {
    kind: 'other',
    action: null,
    title,
    ...NOTHING_REPLACED,
    lines: [...lines],
    proposal: null,
  }
}

/** A card to read here and to answer on the website. */
function otherCard(tool: ToolCard): NewChatCard {
  return cardToRead(wordsOf(tool))
}

/** A card per series of one `proposeSeriesChanges` call; what it left out goes under the last. */
function seriesCards({ output }: ToolCard): NewChatCard[] {
  // The website draws no card for one it cannot read, so neither gets here.
  const { cards, notes } = parseSeriesChangeProposal(output)!
  return cards.map((card, index) => ({
    ...cardToRead({ title: seriesChangeHead(card.title), lines: card.lines }),
    notes: index === cards.length - 1 ? [...card.notes, ...notes] : [...card.notes],
  }))
}

// ── Out and back ──────────────────────────────────────────────────────────────

function knownCards(tool: ToolCard): readonly (NewChatCard | null)[] | null {
  switch (tool.toolName) {
    case 'proposeEvent':
      return [eventCard(tool)]
    case 'proposeAction':
      return [changeCard(tool.output, tool.timeZone)]
    case 'proposeChanges':
      return changeCards(tool)
    case 'proposeSeriesChanges':
      return seriesCards(tool)
    case 'proposeHabit':
      return [habitCard(parseHabitProposal(tool.output)!, tool)]
    case 'proposeMeasureEntry':
      return [measureCard(tool)]
    default:
      return null
  }
}

/**
 * The cards one tool output draws, in order: none when the website draws none,
 * one for most tools, one per change for `proposeChanges` and `proposeSeriesChanges`. A card that could not
 * come back as a change is given as `other`, to read.
 */
export function cardsFromTool(tool: ToolCard): readonly NewChatCard[] {
  if (!rendersToolResult(tool.toolName, tool.output)) return []
  return (knownCards(tool) ?? [null]).map((card) => card ?? otherCard(tool))
}

/** What saving a card writes, every field of it checked. */
export type CardWrite =
  | {
      readonly to: 'event'
      readonly input: OneOffEventInput & { readonly id: string }
      readonly summary: string
    }
  | {
      readonly to: 'series'
      readonly input: HabitSeriesInput | (EventSeriesInput & { readonly id: string })
      readonly summary: string
    }
  | {
      readonly to: 'change'
      readonly proposal: ConfirmChatActionInput
      readonly timeZone: string
      /** The words its card was shown with: the record's when the event no longer has them. */
      readonly shown: z.infer<typeof shownSchema>
    }
  | {
      readonly to: 'measure'
      readonly entry: z.infer<typeof logMeasureEntrySchema>
      readonly timeZone: string
    }

/** Whether the database can hold every text in `proposal`. */
function allStorable(proposal: AnsweredChatCard['proposal']): boolean {
  let held = true
  JSON.stringify(proposal, (key, value: unknown) => {
    held &&= storable(key) && (typeof value !== 'string' || storable(value))
    return value
  })
  return held
}

/** What `card` asks to be written, or null when it is not what a card of its kind holds. */
export function cardWrite({ id, kind, proposal }: AnsweredChatCard): CardWrite | null {
  if (!allStorable(proposal)) return null
  switch (kind) {
    case 'add_event':
      return eventWrite(id, proposal)
    case 'change_event':
      return changeWrite(proposal)
    case 'habit':
      return habitWrite(id, proposal)
    case 'measure_entry':
      return measureWrite(proposal)
  }
}

/** What the line of a declined card says it was: its words, or the entry only its measure can word. */
export type DeclinedCard =
  { readonly summary: string } | Pick<Extract<CardWrite, { readonly to: 'measure' }>, 'entry'>

/**
 * What declining `card` records, or null as `cardWrite`. An event at a time its
 * day skips is worded too: it cannot be saved, and can be declined.
 */
export function declinedCard(card: AnsweredChatCard): DeclinedCard | null {
  if (card.kind === 'add_event') {
    const parsed = sentEventSchema.safeParse(card.proposal)
    return parsed.success && allStorable(card.proposal)
      ? { summary: eventSummary(parsed.data) }
      : null
  }
  const write = cardWrite(card)
  if (write === null) return null
  if (write.to === 'measure') return { entry: write.entry }
  return { summary: write.to === 'change' ? actionCardSummary(write.shown) : write.summary }
}
