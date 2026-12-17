import { describe, expect, it } from 'vitest'
import {
  CHAT_TURN_DEADLINE_MS,
  REPLY_PENDING_WINDOW_MS,
  REPLY_POLL_INTERVAL_MS,
  REPLY_POLL_LIMIT,
  isReplyPending,
} from './reply-pending'

const SENT = new Date('2026-12-07T20:00:00Z')
const SECOND_MS = 1_000
const at = (offsetMs: number): Date => new Date(SENT.getTime() + offsetMs)
// The conversation row's updated_at before the turn: bumped at every settle.
const BEFORE = at(-60 * SECOND_MS)

describe('isReplyPending (#48)', () => {
  it('a user turn newer than the last settle, inside the window: pending', () => {
    expect(isReplyPending({ role: 'user', createdAt: SENT }, BEFORE, at(5 * SECOND_MS))).toBe(true)
  })

  it('an assistant reply as the newest row: not pending', () => {
    expect(isReplyPending({ role: 'assistant', createdAt: SENT }, BEFORE, SENT)).toBe(false)
  })

  it('no rows at all: not pending', () => {
    expect(isReplyPending(undefined, BEFORE, SENT)).toBe(false)
  })

  // A refused, failed, tool-only or deadline-cut turn stores no reply, but
  // its settle bumps the conversation's updated_at past the user turn.
  it('a user turn whose turn has settled: not pending', () => {
    const settled = at(8 * SECOND_MS)
    expect(isReplyPending({ role: 'user', createdAt: SENT }, settled, at(9 * SECOND_MS))).toBe(
      false,
    )
  })

  it('a settle in the same instant as the user turn counts as settled', () => {
    expect(isReplyPending({ role: 'user', createdAt: SENT }, SENT, SENT)).toBe(false)
  })

  it('a turn older than the window is never pending, settled or not', () => {
    const turn = { role: 'user', createdAt: SENT }
    expect(isReplyPending(turn, BEFORE, at(REPLY_PENDING_WINDOW_MS - 1))).toBe(true)
    expect(isReplyPending(turn, BEFORE, at(REPLY_PENDING_WINDOW_MS))).toBe(false)
  })

  it('the window outlasts the turn deadline, and the poll stops within it', () => {
    expect(REPLY_PENDING_WINDOW_MS).toBeGreaterThan(CHAT_TURN_DEADLINE_MS)
    expect(REPLY_POLL_LIMIT * REPLY_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(
      REPLY_PENDING_WINDOW_MS,
    )
    expect((REPLY_POLL_LIMIT - 1) * REPLY_POLL_INTERVAL_MS).toBeLessThan(REPLY_PENDING_WINDOW_MS)
  })
})
