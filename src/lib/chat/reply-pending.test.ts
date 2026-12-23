import { describe, expect, it, vi } from 'vitest'
import { CUT_OFF_ROLE } from './cut-off'
import {
  CHAT_TURN_DEADLINE_MS,
  REPLY_PENDING_WINDOW_MS,
  REPLY_POLL_INTERVAL_MS,
  REPLY_POLL_LIMIT,
  isReplyPending,
  turnDeadlineMs,
} from './reply-pending'
import { CHAT_TURN_LOCK_TTL_MS } from '@/server/chat-turn-lock'

vi.mock('@/lib/redis', () => ({ redis: {} }))

const SENT = new Date('2026-12-07T20:00:00Z')
const SECOND_MS = 1_000

// #48 review: the turn's own signal is the in-flight lock (one per user, for
// one conversation), not conversations.updated_at, which a title or model
// write mid-turn moves too.
describe('isReplyPending (#48)', () => {
  // #898: a Retry stores no new row, so its question can be of any age.
  it.each([
    ['just sent', SENT],
    ['asked days ago, as a Retry of it runs', new Date('2026-12-01T20:00:00Z')],
  ])('a user turn %s, with a turn in flight here: pending', (_name, createdAt) => {
    expect(isReplyPending({ role: 'user', createdAt }, true)).toBe(true)
  })

  // #898: during a Retry of a cut turn its marker is still the newest row.
  it('a cut-off marker with a turn in flight here: pending', () => {
    expect(isReplyPending({ role: CUT_OFF_ROLE, createdAt: SENT }, true)).toBe(true)
  })

  it('an assistant reply as the newest row: not pending, even with a turn in flight', () => {
    expect(isReplyPending({ role: 'assistant', createdAt: SENT }, true)).toBe(false)
  })

  it('no rows at all: not pending', () => {
    expect(isReplyPending(undefined, true)).toBe(false)
  })

  // A refused, failed or deadline-cut turn stores no reply, but its end
  // releases the lock; a crashed turn's lock lapses by itself.
  it.each(['user', CUT_OFF_ROLE])('a newest %s row with no turn in flight: not pending', (role) => {
    expect(isReplyPending({ role, createdAt: SENT }, false)).toBe(false)
  })

  // #898: only the lock bounds a pending reply, so one page load polls until
  // a lock left by a crash has lapsed, and no longer.
  it('the poll outlasts the turn lock by less than one tick', () => {
    const polledMs = REPLY_POLL_LIMIT * REPLY_POLL_INTERVAL_MS
    expect(REPLY_PENDING_WINDOW_MS).toBeGreaterThan(CHAT_TURN_DEADLINE_MS)
    expect(polledMs).toBeGreaterThanOrEqual(CHAT_TURN_LOCK_TTL_MS)
    expect(polledMs - REPLY_POLL_INTERVAL_MS).toBeLessThan(CHAT_TURN_LOCK_TTL_MS)
  })
})

// #883: the deadline runs from the start of the request, as maxDuration does,
// so time spent before the model call comes out of the turn, never out of
// the settle after it.
describe('turnDeadlineMs (#883)', () => {
  const START_MS = SENT.getTime()

  it('a request that reaches the model at once gets the whole deadline', () => {
    expect(turnDeadlineMs(START_MS, START_MS)).toBe(CHAT_TURN_DEADLINE_MS)
  })

  it('time spent before the model call comes off the deadline', () => {
    const SETUP_MS = 40 * SECOND_MS
    expect(turnDeadlineMs(START_MS, START_MS + SETUP_MS)).toBe(CHAT_TURN_DEADLINE_MS - SETUP_MS)
  })

  // AbortSignal.timeout refuses a negative delay; zero cuts the turn at once.
  it('a request that spent the whole deadline before the model call gets none', () => {
    expect(turnDeadlineMs(START_MS, START_MS + CHAT_TURN_DEADLINE_MS)).toBe(0)
    expect(turnDeadlineMs(START_MS, START_MS + CHAT_TURN_DEADLINE_MS + SECOND_MS)).toBe(0)
  })
})
