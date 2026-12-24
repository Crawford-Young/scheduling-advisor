import { eventVersion, readChatTargets, type ChatTargetRow } from '@/server/chat-action-writes'
import { writtenSince } from '@/server/chat-retry-guard'
import {
  deleteCardView,
  invalidChange,
  updateCardView,
  type ActionCardClock,
} from '@/lib/chat/action-card-view'
import { alreadyDone, type AlreadyDone } from '@/lib/chat/already-done'
import { titleMatches } from '@/lib/chat/event-target'
import {
  hasConfirmedChange,
  leftOutNote,
  movedTimes,
  type ChangeProposal,
  type ChangeProposalInput,
  type LeftOutReason,
  type ProposedChangeCard,
} from '@/lib/chat/change-proposal'
import type { TurnRefs } from '@/lib/chat/turn-refs'

// cybond-specs#60: what Cy's proposeChanges tool runs. A PLAIN module, never
// a server action and never client-reachable: `userId` is the chat route's
// session id. It writes nothing. Each ref resolves through this turn's table
// to the caller's own row, read once for the whole call, and each change it
// can make becomes a proposeAction card (the same shape, words and version),
// confirmed the same way (chat-action-writes.ts checks it all again). What is
// left out comes from the rows and this chat's own confirmed lines, never from
// the model: an event that is not the one named, a fixed event, a move already
// made or confirmed, an event that is gone, a second change to one event and a
// change the write would refuse.

interface ProposalOptions {
  readonly refs: TurnRefs
  readonly timeZone: string
  readonly clock: ActionCardClock
  /** The summaries of the cards confirmed in this chat's replayed history. */
  readonly confirmed: readonly string[]
  /** Set on a Retry of a cut-off reply: when the question it retries was asked. */
  readonly retry?: { readonly since: Date } | undefined
}

/** One event the call names: deleted, or started at `to`. */
interface Named {
  readonly ref: string
  readonly title: string
  readonly to?: string
}

const NO_CHANGE_LEFT = 'No change left to propose.'
// A move left out as `moved` is still to be made, so the text must not say none is left.
const NO_CARD_DRAWN = 'No card drawn.'
const COUNTED_REASONS = [
  'done',
  'moved',
  'gone',
  'unknown',
  'mismatch',
  'conflict',
  'invalid',
] as const

/** Every event the call names, in its order: the deletes, then each move group. */
function named(input: ChangeProposalInput): Named[] {
  return [
    ...(input.delete ?? []),
    ...(input.move ?? []).flatMap(({ to, refs }) => refs.map((event) => ({ ...event, to }))),
  ]
}

function fixedNote(row: ChatTargetRow, clock: ActionCardClock): string {
  const { date, time } = deleteCardView(row, clock)
  return `${row.title} · ${date} ${time} is fixed; you can change it yourself.`
}

/**
 * The card a move draws, or why it draws none. An event a confirmed card moved
 * is never moved again by "continue". On a Retry that answer must be true of the
 * time named, so an event at another time is `moved`, never `done`.
 */
function moveCard(
  id: string,
  row: ChatTargetRow,
  to: string,
  { timeZone, clock, confirmed, retry }: ProposalOptions,
): ProposedChangeCard | LeftOutReason {
  const moved = hasConfirmedChange({ title: row.title, ...deleteCardView(row, clock) }, confirmed)
  if (moved && retry === undefined) return 'done'
  if (row.allDay || row.startAt === null) return 'invalid'
  const changes = movedTimes(to, row.startAt, row.endAt, timeZone)
  if (changes === null) return 'invalid'
  if (changes.startAt === row.startAt.toISOString()) return 'done'
  if (moved) return 'moved'
  if (invalidChange(row, changes) !== null) return 'invalid'
  return {
    entityType: 'event',
    entityId: id,
    operation: 'update',
    ...updateCardView(row, changes, clock),
    changes,
    version: eventVersion(row),
  }
}

/**
 * Whether a move that names the event by another title is one already made: on
 * a Retry, the event starts at `to` and was written since the question, so the
 * cut reply may have renamed it too.
 */
async function movedAndRenamed(
  userId: string,
  id: string,
  { startAt, endAt, allDay }: ChatTargetRow,
  to: string | undefined,
  { retry, timeZone }: ProposalOptions,
): Promise<boolean> {
  if (retry === undefined || to === undefined || startAt === null || allDay) return false
  const there = movedTimes(to, startAt, endAt, timeZone)?.startAt === startAt.toISOString()
  return there && (await writtenSince({ userId, since: retry.since }, id))
}

/** The card one named ref draws, or why it draws none. */
async function judged(
  userId: string,
  id: string | undefined,
  row: ChatTargetRow | undefined,
  { title, to }: Named,
  options: ProposalOptions,
): Promise<ProposedChangeCard | LeftOutReason> {
  if (id === undefined || row === undefined) {
    return options.retry !== undefined && to === undefined ? 'gone' : 'unknown'
  }
  if (!titleMatches(row.title, title) && !(await movedAndRenamed(userId, id, row, to, options))) {
    return 'mismatch'
  }
  if (row.fixed) return 'fixed'
  if (to !== undefined) return moveCard(id, row, to, options)
  return {
    entityType: 'event',
    entityId: id,
    operation: 'delete',
    ...deleteCardView(row, options.clock),
    version: eventVersion(row),
  }
}

/**
 * The cards for the changes `userId` can still make among those named, in
 * order, and what was left out; an error naming what was left out when no card
 * is left. A ref named twice is judged once, by its first mention: a later one
 * is a conflict when the first drew a card, and is not counted again when the
 * first was left out. On a Retry, a call whose every change is already made, or
 * deletes an event that is not there, is answered as done.
 */
export async function proposeChatChanges(
  userId: string,
  input: ChangeProposalInput,
  options: ProposalOptions,
): Promise<ChangeProposal | { readonly error: string } | AlreadyDone> {
  const items = named(input).map((item) => ({ ...item, id: options.refs.events.idFor(item.ref) }))
  const ids = [...new Set(items.flatMap(({ id }) => (id === undefined ? [] : [id])))]
  const rows =
    ids.length === 0 ? new Map<string, ChatTargetRow>() : await readChatTargets(userId, ids)
  const leftOut: Record<LeftOutReason, string[]> = {
    fixed: [],
    done: [],
    moved: [],
    gone: [],
    unknown: [],
    mismatch: [],
    conflict: [],
    invalid: [],
  }
  const fixedNotes: string[] = []
  const cards: ProposedChangeCard[] = []
  // Each ref judged so far, and whether its first mention drew a card.
  const drew = new Map<string, boolean>()
  for (const item of items) {
    const { ref, id } = item
    const first = drew.get(ref)
    if (first === false) continue
    const row = id === undefined ? undefined : rows.get(id)
    const card = first === true ? 'conflict' : await judged(userId, id, row, item, options)
    if (first === undefined) drew.set(ref, typeof card !== 'string')
    if (typeof card !== 'string') cards.push(card)
    else leftOut[card].push(ref)
    if (card === 'fixed') fixedNotes.push(fixedNote(row!, options.clock))
  }
  const notes = [
    ...fixedNotes,
    ...COUNTED_REASONS.filter((reason) => leftOut[reason].length > 0).map((reason) =>
      leftOutNote(reason, leftOut[reason].length),
    ),
  ]
  if (cards.length === 0) {
    const text = [leftOut.moved.length > 0 ? NO_CARD_DRAWN : NO_CHANGE_LEFT, ...notes].join(' ')
    const done = new Set([...leftOut.done, ...leftOut.gone])
    const allDone = items.every(({ ref }) => done.has(ref))
    if (options.retry === undefined || !allDone) return { error: text }
    return alreadyDone(text)
  }
  const { gone, moved, ...rest } = leftOut
  return {
    cards,
    notes,
    leftOut: { ...rest, ...(gone.length > 0 && { gone }), ...(moved.length > 0 && { moved }) },
  }
}
