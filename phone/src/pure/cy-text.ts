/** What a person reads about Cy: why a message or a card did not go through, and what a card does. */
import type { Standing, Tail } from './chat-turns'
import type { CardAction, CardOutcome, ChatCard } from './chat-types'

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
}

const OFFLINE = "You're offline."
const CHANGE_IT: Problem = {
  text: "Cy can't take this message. Change it and send it again.",
  again: false,
}

const SEND_PROBLEMS = new Map<string | undefined, Problem>([
  [
    'out_of_tokens',
    { text: "You're out of tokens. You can see them on the website.", again: true },
  ],
  [
    'turn_in_flight_elsewhere',
    { text: 'Cy is still answering in another chat. Try again in a moment.', again: true },
  ],
  ['unavailable', { text: "Cy isn't available now. Try again later.", again: true }],
  ['website_only', { text: 'This chat goes on on the website.', again: false }],
  ['not_found', { text: 'This chat is gone. Start a new one.', again: false }],
  ['invalid_request', CHANGE_IT],
  ['payload_too_large', CHANGE_IT],
])

function waitText(seconds: number | undefined): string {
  return seconds === undefined
    ? 'Wait a few minutes, then try again.'
    : `Try again in ${Math.ceil(seconds / SECONDS_PER_MINUTE)} min.`
}

const SIGNED_OUT: Problem = { text: "You're signed out. Sign in again.", again: false }

/** Why a message was not taken. */
export function sendProblem({ kind, code, retryAfterSec }: Failure): Problem {
  const known = SEND_PROBLEMS.get(code)
  if (known !== undefined) return known
  switch (kind) {
    case 'offline':
      return { text: `${OFFLINE} Your message is still here.`, again: true }
    case 'rate_limited':
      return { text: `Too many messages. ${waitText(retryAfterSec)}`, again: true }
    case 'unauthorized':
      return SIGNED_OUT
    default:
      return { text: "Cy couldn't answer. Try again.", again: true }
  }
}

const TAILS: Readonly<Record<Tail['how'] | Standing, string>> = {
  writing: 'Cy is writing.',
  looking: 'Cy is still answering.',
  unanswered: 'This has no answer yet.',
  stopped_early: 'Cy stopped early. What it changed is saved, so check your calendar.',
  refused: "Cy can't answer this. Ask in another way.",
  cut_off: 'The answer was cut off.',
  failed: "Cy couldn't answer.",
  stuck: 'This was not answered. Write it again.',
  passed: 'This was not answered.',
}

/** How the last reply stands. `isOver`: the phone stopped looking for it. */
export const tailText = (how: Tail['how'] | Standing, isOver: boolean): string =>
  how === 'looking' && isOver ? "Cy's answer isn't here yet." : TAILS[how]

/** Why nobody knows yet what a tap on a card came to. */
export function cardProblem({ kind, code, retryAfterSec }: Failure): Problem {
  if (code === 'turn_in_flight' || code === 'turn_in_flight_elsewhere') {
    return { text: 'Cy is still answering. Try again in a moment.', again: true }
  }
  const known = SEND_PROBLEMS.get(code)
  if (known !== undefined) return known
  switch (kind) {
    case 'offline':
      return { text: `${OFFLINE} Try again.`, again: true }
    case 'rate_limited':
      return { text: `Too many tries. ${waitText(retryAfterSec)}`, again: true }
    case 'unauthorized':
      return SIGNED_OUT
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
