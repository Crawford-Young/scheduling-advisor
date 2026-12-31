import type { CardOutcome, ChatCard } from './chat-types'
import {
  askProblem,
  badgeOf,
  busyText,
  cardProblem,
  confirmLabel,
  headOf,
  outcomeText,
  tailText,
  unsentText,
} from './cy-text'

const MARKS = /[–—]/

describe('a message that was not sent', () => {
  it.each([
    [null, 'The app was closed too early.'],
    [{ kind: 'offline' }, "You're offline."],
    [{ kind: 'rate_limited' }, 'Too many messages. Wait a few minutes, then try again.'],
    [{ kind: 'rate_limited', retryAfterSec: 90 }, 'Too many messages. Try again in 2 min.'],
    [{ kind: 'server' }, "Cy couldn't take it. Try again."],
    [{ kind: 'server', code: 'unavailable' }, "Cy isn't available now. Try again later."],
    [{ kind: 'unauthorized' }, "You're signed out. Sign in again."],
    [{ code: 'out_of_tokens' }, "You're out of tokens. You can see them on the website."],
    [{ code: 'turn_in_flight' }, 'Cy is still answering another message. Try again in a moment.'],
    [
      { code: 'turn_in_flight_elsewhere' },
      'Cy is still answering in another chat. Try again in a moment.',
    ],
    [{ code: 'website_only' }, 'This chat goes on on the website.'],
    [{ code: 'not_found' }, 'This chat is gone. Try again to send it in a new one.'],
    [{ code: 'invalid_request' }, "Cy can't take it. Write it in other words."],
    [{ code: 'payload_too_large' }, 'It is too long for Cy.'],
    [{ code: 'a_code_of_later' }, "Cy couldn't take it. Try again."],
  ])('%j', (why, text) => {
    const failure = why === null ? null : { kind: 'refused', ...why }
    expect(unsentText({ state: 'not_sent', why: failure })).toBe(`Not sent. ${text}`)
    expect(text).not.toMatch(MARKS)
  })

  it('says when it is on its way', () => {
    expect(unsentText({ state: 'sending', why: null })).toBe('Sending…')
  })
})

describe('asking for a reply once more', () => {
  it.each([
    [{ kind: 'offline' }, "You're offline, so Cy wasn't asked again.", true],
    [{ kind: 'server' }, "Cy couldn't answer. Try again.", true],
    [{ kind: 'unauthorized' }, "You're signed out. Sign in again.", false],
    [{ code: 'website_only' }, 'This chat goes on on the website.', false],
    [{ code: 'not_found' }, 'This chat is gone. Start a new one.', false],
    [{ code: 'invalid_request' }, "Cy can't answer this. Ask in another way.", false],
  ])('%j', (why, text, again) => {
    const failure = { kind: 'refused', ...why }
    expect(askProblem(failure)).toEqual({ text, again })
    expect(tailText({ how: 'unanswered', why: failure }, false)).toBe(text)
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
    [{ kind: 'refused', code: 'not_found' }, 'This chat is gone. Start a new one.', false],
    [{ kind: 'server', code: 'unavailable' }, "Cy isn't available now. Try again later.", true],
    [
      { kind: 'refused', code: 'out_of_tokens' },
      "You're out of tokens. You can see them on the website.",
      true,
    ],
    [{ kind: 'cut_short' }, 'Cy stopped early, so this may not be skipped yet. Try again.', true],
  ])('that came to nothing says why: %j', (failure, text, again) => {
    expect(cardProblem(failure)).toEqual({ text, again })
    expect(text).not.toMatch(MARKS)
  })

  it.each(['invalid_request', 'payload_too_large', 'unsupported_media_type', 'a_code_of_later'])(
    'the server would refuse again goes to the website: %s',
    (code) => {
      expect(cardProblem({ kind: 'refused', code })).toEqual({
        text: "Cy can't do this card here. Open it on the website.",
        again: false,
        onWebsite: true,
      })
    },
  )

  it('of a chat of the website goes there', () => {
    expect(cardProblem({ kind: 'refused', code: 'website_only' })).toEqual({
      text: 'This chat goes on on the website.',
      again: false,
      onWebsite: true,
    })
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
    ['stuck', 'This was not answered. Write it again.'],
  ] as const)('says how the reply stands: %s', (how, text) => {
    expect(tailText({ how }, false)).toBe(text)
    expect(text).not.toMatch(MARKS)
  })

  it('says when it stopped looking for the reply', () => {
    expect(tailText({ how: 'looking' }, true)).toBe("Cy's answer isn't here yet.")
  })
})
