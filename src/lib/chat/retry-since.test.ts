import { describe, expect, it } from 'vitest'
import { retrySince } from '@/lib/chat/retry-since'

const at = (minute: number): Date => new Date(Date.UTC(2026, 5, 8, 12, minute))

/** Stored rows a minute apart, oldest first: each a role and its text. */
function rows(...turns: ReadonlyArray<readonly [string, string]>) {
  return turns.map(([role, content], minute) => ({ role, content, createdAt: at(minute) }))
}

describe('retrySince: the question a Retry is about', () => {
  it('is the typed question itself, not an earlier one that was cut off too', () => {
    expect(retrySince(rows(['user', 'Add a run'], ['user', 'Add a swim']))).toEqual(at(1))
  })

  it('for a card line, is the newest typed question no reply has answered', () => {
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
    ).toEqual(at(3))
  })

  it('for a card line with no typed question, is the earliest line that asked for a reply', () => {
    expect(
      retrySince(
        rows(
          ['assistant', 'Proposed: Swim'],
          ['user', '[CONFIRMED] Run — 2026-06-08 07:00–08:00'],
          ['user', '[DENY] Swim reason: too early'],
          ['user', '[CONFIRM] Move Lunch'],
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

  it('is nothing when no question waits for a reply', () => {
    expect(retrySince(rows(['user', 'Add a run'], ['assistant', 'Done']))).toBeUndefined()
  })
})
