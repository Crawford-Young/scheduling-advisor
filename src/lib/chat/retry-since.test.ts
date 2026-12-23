import { describe, expect, it } from 'vitest'
import { retrySince } from '@/lib/chat/retry-since'

const at = (minute: number): Date => new Date(Date.UTC(2026, 5, 8, 12, minute))

/** Stored rows a minute apart, oldest first: each a role and its text. */
function rows(...turns: ReadonlyArray<readonly [string, string]>) {
  return turns.map(([role, content], minute) => ({ role, content, createdAt: at(minute) }))
}

describe('retrySince: the question a Retry is about', () => {
  it('is the earliest question no reply has answered: the turn answers them all', () => {
    expect(retrySince(rows(['user', 'Add a run'], ['user', 'continue']))).toEqual(at(0))
  })

  it('for a card line, is the earliest unanswered question before it', () => {
    expect(
      retrySince(
        rows(
          ['user', 'Old question'],
          ['assistant', 'Answered'],
          ['user', 'Add a run'],
          ['user', 'Add a swim'],
          ['user', '[CONFIRMED] Swim — 2026-06-08 07:00–08:00'],
        ),
      ),
    ).toEqual(at(2))
  })

  it('passes over a line that only records, and stops at one that asked for a reply', () => {
    expect(
      retrySince(
        rows(
          ['assistant', 'Proposed: Swim'],
          ['user', '[CONFIRMED] Run — 2026-06-08 07:00–08:00'],
          ['user', '[DENY] Swim reason: too early'],
          ['user', 'Add lunch'],
          ['user', '[CONFIRMED] Swim — 2026-06-08 09:00–10:00'],
        ),
      ),
    ).toEqual(at(2))
  })

  it('stops at a reply with no text, which answered what came before', () => {
    expect(
      retrySince(rows(['user', 'Add a run'], ['assistant', ''], ['user', '[CONFIRMED] Run'])),
    ).toEqual(at(2))
  })

  it('passes over an empty row', () => {
    expect(
      retrySince(rows(['user', 'Add a run'], ['user', ''], ['user', '[CONFIRMED] Run'])),
    ).toEqual(at(0))
  })

  it('is the newest line itself when every one only records', () => {
    expect(
      retrySince(rows(['assistant', 'Done'], ['user', '[CONFIRMED] Run'], ['user', '[DENY]'])),
    ).toEqual(at(2))
  })

  it('is nothing when no question waits for a reply', () => {
    expect(retrySince(rows(['user', 'Add a run'], ['assistant', 'Done']))).toBeUndefined()
  })
})
