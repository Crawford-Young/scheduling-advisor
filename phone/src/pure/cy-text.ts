/** What a person reads about Cy: why a message or a card did not go through, and what a card does. */
import type { Tail } from './chat-turns'
import type { CardAction, CardOutcome, ChatCard } from './chat-types'
import type { Unsent } from './outbox'

const SECONDS_PER_MINUTE = 60

/** The part of a failed call these sentences tell apart. */
export interface Failure {
  readonly kind: string
  readonly code?: string
  readonly retryAfterSec?: number
}

export interface Problem {
  readonly text: string
  /** Sending the same once more can help. */
  readonly again: boolean
  /** The website can do it. */
  readonly onWebsite?: true
}

const SIGNED_OUT = "You're signed out. Sign in again."
const ON_THE_WEBSITE = 'This chat goes on on the website.'

const REASONS = new Map<string | undefined, string>([
  ['out_of_tokens', "You're out of tokens. You can see them on the website."],
  ['turn_in_flight', 'Cy is still answering another message. Try again in a moment.'],
  ['turn_in_flight_elsewhere', 'Cy is still answering in another chat. Try again in a moment.'],
  ['unavailable', "Cy isn't available now. Try again later."],
  ['website_only', ON_THE_WEBSITE],
])
/** Asking for the same once more would come to the same. */
const FINAL: readonly (string | undefined)[] = [
  ...['website_only', 'not_found', 'invalid_request', 'payload_too_large'],
  'unsupported_media_type',
]

function waitText(seconds: number | undefined): string {
  return seconds === undefined
    ? 'Wait a few minutes, then try again.'
    : `Try again in ${Math.ceil(seconds / SECONDS_PER_MINUTE)} min.`
}

function reasonText({ kind, code, retryAfterSec }: Failure): string | undefined {
  const known = REASONS.get(code)
  if (known !== undefined) return known
  if (kind === 'rate_limited') return `Too many messages. ${waitText(retryAfterSec)}`
  return kind === 'unauthorized' ? SIGNED_OUT : undefined
}

function whyNotSent(why: Failure): string {
  switch (why.code) {
    case 'not_found':
      return 'This chat is gone. Try again to send it in a new one.'
    case 'payload_too_large':
      return 'It is too long for Cy.'
    case 'invalid_request':
    case 'unsupported_media_type':
      return "Cy can't take it. Write it in other words."
  }
  if (why.kind === 'offline') return "You're offline."
  return reasonText(why) ?? "Cy couldn't take it. Try again."
}

/** Below a message the server doesn't have. */
export function unsentText({ state, why }: Pick<Unsent, 'state' | 'why'>): string {
  if (state === 'sending') return 'Sending…'
  // Only what an earlier run of the app was still sending has no reason.
  return `Not sent. ${why === null ? 'The app was closed too early.' : whyNotSent(why)}`
}

/** Why Cy could not be asked once more for an answer to a message it has. */
export function askProblem(why: Failure): Problem {
  const again = !FINAL.includes(why.code) && why.kind !== 'unauthorized'
  if (why.kind === 'offline') return { text: "You're offline, so Cy wasn't asked again.", again }
  if (why.code === 'not_found') return { text: 'This chat is gone. Start a new one.', again }
  if (FINAL.includes(why.code) && why.code !== 'website_only') {
    return { text: TAILS.refused, again }
  }
  return { text: reasonText(why) ?? "Cy couldn't answer. Try again.", again }
}

const TAILS: Readonly<Record<Tail['how'], string>> = {
  writing: 'Cy is writing.',
  looking: 'Cy is still answering.',
  unanswered: 'This has no answer yet.',
  stopped_early: 'Cy stopped early. What it changed is saved, so check your calendar.',
  refused: "Cy can't answer this. Ask in another way.",
  cut_off: 'The answer was cut off.',
  failed: "Cy couldn't answer.",
  stuck: 'This was not answered. Write it again.',
}

/** How the last reply stands. `isOver`: the phone stopped looking for it. */
export function tailText({ how, why }: Tail, isOver: boolean): string {
  if (why !== undefined) return askProblem(why).text
  return how === 'looking' && isOver ? "Cy's answer isn't here yet." : TAILS[how]
}

/** Cy's answer to a skipped card ended before its end. */
export const CUT_SHORT = 'cut_short'

/** Why nobody knows yet what a tap on a card came to. */
export function cardProblem(why: Failure): Problem {
  const { kind, code, retryAfterSec } = why
  switch (code) {
    case 'turn_in_flight':
    case 'turn_in_flight_elsewhere':
      return { text: 'Cy is still answering. Try again in a moment.', again: true }
    case 'website_only':
      return { text: ON_THE_WEBSITE, again: false, onWebsite: true }
    case 'not_found':
      return { text: 'This chat is gone. Start a new one.', again: false }
  }
  const known = REASONS.get(code)
  if (known !== undefined) return { text: known, again: true }
  switch (kind) {
    case 'offline':
      return { text: "You're offline. Try again.", again: true }
    case 'rate_limited':
      return { text: `Too many tries. ${waitText(retryAfterSec)}`, again: true }
    case 'unauthorized':
      return { text: SIGNED_OUT, again: false }
    case 'refused':
      return {
        text: "Cy can't do this card here. Open it on the website.",
        again: false,
        onWebsite: true,
      }
    case CUT_SHORT:
      return { text: 'Cy stopped early, so this may not be skipped yet. Try again.', again: true }
    default:
      return { text: 'No answer. Try again.', again: true }
  }
}

interface Words {
  readonly head: string
  readonly confirm: string
  readonly busy: string
  readonly badge: string
}

const WORDS: Readonly<Record<CardAction, Words>> = {
  add: { head: 'New event', confirm: 'Add', busy: 'Adding…', badge: 'Added' },
  change: { head: 'Change', confirm: 'Change', busy: 'Changing…', badge: 'Changed' },
  move: { head: 'Move', confirm: 'Move', busy: 'Moving…', badge: 'Moved' },
  delete: { head: 'Delete', confirm: 'Delete', busy: 'Deleting…', badge: 'Deleted' },
  create: { head: 'New habit', confirm: 'Add', busy: 'Adding…', badge: 'Added' },
  log: { head: 'Log', confirm: 'Log', busy: 'Logging…', badge: 'Logged' },
}

const wordsOf = ({ action }: ChatCard): Words => WORDS[action ?? 'change']

/** What the card would do, above its title. */
export const headOf = (card: ChatCard): string | null =>
  card.action === null ? null : wordsOf(card).head
/** What its check does, for a screen reader. */
export const confirmLabel = (card: ChatCard): string => wordsOf(card).confirm
/** While what was tapped runs. */
export const busyText = (card: ChatCard, how: 'confirm' | 'decline'): string =>
  how === 'decline' ? 'Skipping…' : wordsOf(card).busy
export const badgeOf = (card: ChatCard): string => wordsOf(card).badge

/** Why a confirmed card saved nothing. Only after `failed` does the same tap help. */
export function outcomeText(outcome: Exclude<CardOutcome, 'done'>, card: ChatCard): string {
  switch (outcome) {
    case 'missing':
      return card.action === 'delete'
        ? 'It was already gone.'
        : 'This is not there any more. Ask Cy again.'
    case 'changed':
      return 'This event changed in the meantime, so nothing was changed. Ask Cy again.'
    case 'fixed':
      return "This event is fixed, so Cy can't change it. You can, in the calendar."
    case 'goal':
      return "This event marks a goal as done, so Cy can't change it here."
    case 'declined':
      return 'This was skipped before. Ask Cy again.'
    case 'invalid':
      return "This can't be saved as Cy wrote it. Ask Cy again."
    case 'failed':
      return "It wasn't saved. Try again."
  }
}
