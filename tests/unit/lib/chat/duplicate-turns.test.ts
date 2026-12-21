import { describe, it, expect } from 'vitest'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'

const user = (content: string) => ({ role: 'user', content })
const assistant = (content: string) => ({ role: 'assistant', content })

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

  it('keeps the first row, with its other fields', () => {
    const first = { id: 'one', role: 'user', content: 'a' }
    const second = { id: 'two', role: 'user', content: 'a' }
    expect(dropAdjacentDuplicateUserTurns([first, second])).toEqual([first])
  })

  it('never collapses identical adjacent assistant turns', () => {
    const rows = [user('q'), assistant('a'), assistant('a')]
    expect(dropAdjacentDuplicateUserTurns(rows)).toEqual(rows)
  })

  it('returns an empty list for none', () => {
    expect(dropAdjacentDuplicateUserTurns([])).toEqual([])
  })
})
