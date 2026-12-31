import type { CardOutcome, ChatCard } from './chat-types'
import {
  badgeOf,
  busyText,
  cardProblem,
  confirmLabel,
  headOf,
  outcomeText,
  sendProblem,
  tailText,
} from './cy-text'

const MARKS = /[–—]/

describe('why a message was not sent', () => {
  it.each([
    [{ kind: 'offline' }, "You're offline. Your message is still here.", true],
    [{ kind: 'rate_limited' }, 'Too many messages. Wait a few minutes, then try again.', true],
    [{ kind: 'rate_limited', retryAfterSec: 90 }, 'Too many messages. Try again in 2 min.', true],
    [{ kind: 'server' }, "Cy couldn't answer. Try again.", true],
    [{ kind: 'server', code: 'unavailable' }, "Cy isn't available now. Try again later.", true],
    [{ kind: 'unreadable' }, "Cy couldn't answer. Try again.", true],
    [{ kind: 'unauthorized' }, "You're signed out. Sign in again.", false],
    [
      { kind: 'refused', code: 'out_of_tokens' },
      "You're out of tokens. You can see them on the website.",
      true,
    ],
    [
      { kind: 'refused', code: 'turn_in_flight_elsewhere' },
      'Cy is still answering in another chat. Try again in a moment.',
      true,
    ],
    [{ kind: 'refused', code: 'website_only' }, 'This chat goes on on the website.', false],
    [{ kind: 'refused', code: 'not_found' }, 'This chat is gone. Start a new one.', false],
    [
      { kind: 'refused', code: 'invalid_request' },
      "Cy can't take this message. Change it and send it again.",
      false,
    ],
    [
      { kind: 'refused', code: 'payload_too_large' },
      "Cy can't take this message. Change it and send it again.",
      false,
    ],
  ] as const)('%j', (failure, text, again) => {
    expect(sendProblem(failure)).toEqual({ text, again })
    expect(text).not.toMatch(MARKS)
  })
})

describe('a card', () => {
  const card = (over: Partial<ChatCard>): ChatCard => ({
    id: 'k1',
    kind: 'change_event',
    action: 'change',
    title: 'Yoga',
    before: [],
    lines: [],
    notes: [],
    proposal: {},
    ...over,
  })

  it.each([
    ['add', 'New event', 'Add', 'Added'],
    ['change', 'Change', 'Change', 'Changed'],
    ['move', 'Move', 'Move', 'Moved'],
    ['delete', 'Delete', 'Delete', 'Deleted'],
    ['create', 'New habit', 'Add', 'Added'],
    ['log', 'Log', 'Log', 'Logged'],
  ] as const)('to %s says so before and after', (action, head, label, badge) => {
    expect(headOf(card({ action }))).toBe(head)
    expect(confirmLabel(card({ action }))).toBe(label)
    expect(badgeOf(card({ action }))).toBe(badge)
  })

  it('of an unknown kind has no head', () => {
    expect(headOf(card({ kind: 'other', action: null }))).toBeNull()
  })

  it('names what a refused change came to', () => {
    const outcomes: readonly Exclude<CardOutcome, 'done'>[] = [
      ...(['missing', 'changed', 'fixed', 'goal'] as const),
      ...(['declined', 'invalid', 'failed'] as const),
    ]
    const texts = outcomes.map((outcome) => outcomeText(outcome, card({})))
    expect(new Set(texts).size).toBe(outcomes.length)
    for (const text of texts) expect(text).not.toMatch(MARKS)
  })

  it('that deletes something gone already has nothing left to do', () => {
    expect(outcomeText('missing', card({ action: 'delete' }))).toBe('It was already gone.')
    expect(outcomeText('missing', card({}))).toBe('This is not there any more. Ask Cy again.')
  })

  it.each([
    [{ kind: 'offline' }, "You're offline. Try again.", true],
    [{ kind: 'rate_limited' }, 'Too many tries. Wait a few minutes, then try again.', true],
    [{ kind: 'rate_limited', retryAfterSec: 90 }, 'Too many tries. Try again in 2 min.', true],
    [
      { kind: 'refused', code: 'turn_in_flight' },
      'Cy is still answering. Try again in a moment.',
      true,
    ],
    [
      { kind: 'refused', code: 'turn_in_flight_elsewhere' },
      'Cy is still answering. Try again in a moment.',
      true,
    ],
    [{ kind: 'server' }, 'No answer. Try again.', true],
    [{ kind: 'unreadable' }, 'No answer. Try again.', true],
    [{ kind: 'unauthorized' }, "You're signed out. Sign in again.", false],
    [{ kind: 'refused', code: 'website_only' }, 'This chat goes on on the website.', false],
    [{ kind: 'refused', code: 'not_found' }, 'This chat is gone. Start a new one.', false],
    [{ kind: 'server', code: 'unavailable' }, "Cy isn't available now. Try again later.", true],
    [
      { kind: 'refused', code: 'out_of_tokens' },
      "You're out of tokens. You can see them on the website.",
      true,
    ],
    [
      { kind: 'refused', code: 'invalid_request' },
      "Cy can't take this message. Change it and send it again.",
      false,
    ],
    [
      { kind: 'refused', code: 'payload_too_large' },
      "Cy can't take this message. Change it and send it again.",
      false,
    ],
  ] as const)('that came to nothing says why: %j', (failure, text, again) => {
    expect(cardProblem(failure)).toEqual({ text, again })
  })

  it.each([
    ['add', 'Adding…'],
    ['change', 'Changing…'],
    ['move', 'Moving…'],
    ['delete', 'Deleting…'],
    ['create', 'Adding…'],
    ['log', 'Logging…'],
  ] as const)('says what it is doing: %s', (action, text) => {
    expect(busyText(card({ action }), 'confirm')).toBe(text)
    expect(busyText(card({ action }), 'decline')).toBe('Skipping…')
  })
})

describe('below the last message', () => {
  it.each([
    ['writing', 'Cy is writing.'],
    ['looking', 'Cy is still answering.'],
    ['unanswered', 'This has no answer yet.'],
    ['stopped_early', 'Cy stopped early. What it changed is saved, so check your calendar.'],
    ['refused', "Cy can't answer this. Ask in another way."],
    ['cut_off', 'The answer was cut off.'],
    ['failed', "Cy couldn't answer."],
    ['passed', 'This was not answered.'],
    ['stuck', 'This was not answered. Write it again.'],
  ] as const)('says how the reply stands: %s', (how, text) => {
    expect(tailText(how, false)).toBe(text)
    expect(text).not.toMatch(MARKS)
  })

  it('says when it stopped looking for the reply', () => {
    expect(tailText('looking', true)).toBe("Cy's answer isn't here yet.")
  })
})
