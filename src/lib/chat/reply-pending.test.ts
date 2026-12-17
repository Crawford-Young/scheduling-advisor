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
const USER_TURN = { role: 'user', createdAt: SENT }

// #48 review: the turn's own signal is the in-flight lock (one per user, for
// one conversation), not conversations.updated_at, which a title or model
// write mid-turn moves too.
describe('isReplyPending (#48)', () => {
  it('a user turn while this conversation has a turn in flight: pending', () => {
    expect(isReplyPending(USER_TURN, true, at(5 * SECOND_MS))).toBe(true)
  })

  it('an assistant reply as the newest row: not pending, even with a turn in flight', () => {
    expect(isReplyPending({ role: 'assistant', createdAt: SENT }, true, SENT)).toBe(false)
  })

  it('no rows at all: not pending', () => {
    expect(isReplyPending(undefined, true, SENT)).toBe(false)
  })

  // A refused, failed, tool-only or deadline-cut turn stores no reply, but
  // its end releases the lock.
  it('a user turn with no turn in flight: not pending', () => {
    expect(isReplyPending(USER_TURN, false, at(5 * SECOND_MS))).toBe(false)
  })

  it('a turn older than the window is never pending, in flight or not', () => {
    expect(isReplyPending(USER_TURN, true, at(REPLY_PENDING_WINDOW_MS - 1))).toBe(true)
    expect(isReplyPending(USER_TURN, true, at(REPLY_PENDING_WINDOW_MS))).toBe(false)
  })

  it('the window outlasts the turn deadline, and the poll stops within it', () => {
    expect(REPLY_PENDING_WINDOW_MS).toBeGreaterThan(CHAT_TURN_DEADLINE_MS)
    expect(REPLY_POLL_LIMIT * REPLY_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(
      REPLY_PENDING_WINDOW_MS,
    )
    expect((REPLY_POLL_LIMIT - 1) * REPLY_POLL_INTERVAL_MS).toBeLessThan(REPLY_PENDING_WINDOW_MS)
  })
})
