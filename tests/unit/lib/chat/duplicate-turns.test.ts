import { describe, it, expect } from 'vitest'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'

interface Row {
  readonly role: string
  readonly content: string
}

const user = (content: string): Row => ({ role: 'user', content })
const assistant = (content: string): Row => ({ role: 'assistant', content })

describe('dropAdjacentDuplicateUserTurns (#396)', () => {
  it('collapses two identical adjacent user turns to one', () => {
    expect(dropAdjacentDuplicateUserTurns([user('Plan my week'), user('Plan my week')])).toEqual([
      user('Plan my week'),
    ])
  })

  it('keeps the same text when an assistant turn separates it', () => {
    const rows = [user('Hi'), assistant('Hello'), user('Hi')]
    expect(dropAdjacentDuplicateUserTurns(rows)).toEqual(rows)
  })

  it('keeps adjacent user turns whose text differs', () => {
    const rows = [user('Plan my week'), user('Plan my week.')]
    expect(dropAdjacentDuplicateUserTurns(rows)).toEqual(rows)
  })

  it('collapses three in a row to one', () => {
    expect(dropAdjacentDuplicateUserTurns([user('a'), user('a'), user('a')])).toEqual([user('a')])
  })

  // The newest row's id is the one the Retry check compares (#396 review).
  it('keeps the last row of a run, with its other fields', () => {
    const first = { id: 'one', role: 'user', content: 'a' }
    const second = { id: 'two', role: 'user', content: 'a' }
    expect(dropAdjacentDuplicateUserTurns([first, second])).toEqual([second])
  })

  it('never collapses identical adjacent assistant turns', () => {
    const rows = [user('q'), assistant('a'), assistant('a')]
    expect(dropAdjacentDuplicateUserTurns(rows)).toEqual(rows)
  })

  // cybond-specs#52: two cards with the same proposal, both confirmed, send the
  // same line twice. Each is its own write, so neither may hide the other.
  it('keeps identical adjacent card lines that only record, while a doubled question still collapses', () => {
    const logged = user('[CONFIRMED] Logged 5 km for Running on 2027-01-05')
    const denied = user('[DENY] Standup — 2027-01-05 09:00–10:00')
    const rows = [user('Log both runs'), user('Log both runs'), logged, logged, denied, denied]
    expect(dropAdjacentDuplicateUserTurns(rows)).toEqual([
      user('Log both runs'),
      logged,
      logged,
      denied,
      denied,
    ])
  })

  it('still collapses a doubled line that gets a reply, such as a reasoned denial', () => {
    const reasoned = user('[DENY] Standup — 2027-01-05 09:00–10:00 reason: too early')
    expect(dropAdjacentDuplicateUserTurns([reasoned, reasoned])).toEqual([reasoned])
  })

  it('returns an empty list for none', () => {
    expect(dropAdjacentDuplicateUserTurns([])).toEqual([])
  })
})
