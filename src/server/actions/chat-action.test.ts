import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#52: the card's Confirm calls this 'use server' action. It is a
// client-callable POST, so identity comes only from auth() inside it, never
// from the input; the plain module rechecks and writes.

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/chat-action-writes', () => ({
  confirmChatAction: vi.fn(),
  confirmChatActions: vi.fn(),
}))
vi.mock('@/server/chat-series-changes', () => ({ confirmSeriesChanges: vi.fn() }))

import { auth } from '@/auth'
import { confirmChatAction, confirmChatActions } from '@/server/chat-action-writes'
import { confirmSeriesChanges } from '@/server/chat-series-changes'
import {
  confirmProposedAction,
  confirmProposedActions,
  confirmProposedSeriesChanges,
} from '@/server/actions/chat-action'

const INPUT = {
  entityId: '0b6f2a4e-1c3d-4e5f-8a7b-9c0d1e2f3a4b',
  operation: 'delete',
  version: 'a'.repeat(64),
}

const mockAuth = vi.mocked(auth as unknown as () => Promise<unknown>)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(confirmChatAction).mockResolvedValue({ done: true })
})

describe('confirmProposedAction', () => {
  it("confirms as the session's user, never one the input names", async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    const forged = { ...INPUT, userId: 'u2' }
    await expect(confirmProposedAction(forged)).resolves.toEqual({ done: true })
    expect(confirmChatAction).toHaveBeenCalledWith('u1', forged)
  })

  it('refuses without a session, before any read or write', async () => {
    mockAuth.mockResolvedValue(null)
    await expect(confirmProposedAction(INPUT)).resolves.toEqual({ error: 'Unauthorized' })
    mockAuth.mockResolvedValue({ user: {} })
    await expect(confirmProposedAction(INPUT)).resolves.toEqual({ error: 'Unauthorized' })
    expect(confirmChatAction).not.toHaveBeenCalled()
  })

  it("passes the recheck's refusal back to the card", async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    vi.mocked(confirmChatAction).mockResolvedValue({ refused: 'changed' })
    await expect(confirmProposedAction(INPUT)).resolves.toEqual({ refused: 'changed' })
  })
})

describe('confirmProposedActions (Confirm all)', () => {
  const BATCH = [INPUT, { ...INPUT, entityId: '1c7a3b5f-2d4e-4f6a-9b8c-0d1e2f3a4b5c' }]

  beforeEach(() => {
    vi.mocked(confirmChatActions).mockResolvedValue({ results: [{ done: true }, { done: true }] })
  })

  it("confirms the batch as the session's user, never one an item names", async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    const forged = BATCH.map((item) => ({ ...item, userId: 'u2' }))
    await expect(confirmProposedActions(forged)).resolves.toEqual({
      results: [{ done: true }, { done: true }],
    })
    expect(confirmChatActions).toHaveBeenCalledExactlyOnceWith('u1', forged)
  })

  it('refuses without a session, before any count, read or write', async () => {
    mockAuth.mockResolvedValue(null)
    await expect(confirmProposedActions(BATCH)).resolves.toEqual({ error: 'Unauthorized' })
    mockAuth.mockResolvedValue({ user: {} })
    await expect(confirmProposedActions(BATCH)).resolves.toEqual({ error: 'Unauthorized' })
    expect(confirmChatActions).not.toHaveBeenCalled()
  })

  it('passes each item’s answer back to its card', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    vi.mocked(confirmChatActions).mockResolvedValue({
      results: [{ done: true }, { refused: 'fixed' }],
    })
    await expect(confirmProposedActions(BATCH)).resolves.toEqual({
      results: [{ done: true }, { refused: 'fixed' }],
    })
  })
})

describe('confirmProposedSeriesChanges', () => {
  const CARDS = [{ seriesId: INPUT.entityId, version: INPUT.version, userId: 'u2' }]

  it("confirms the cards as the session's user, never one an item names", async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    vi.mocked(confirmSeriesChanges).mockResolvedValue({ results: [{ refused: 'changed' }] })
    await expect(confirmProposedSeriesChanges(CARDS)).resolves.toEqual({
      results: [{ refused: 'changed' }],
    })
    expect(confirmSeriesChanges).toHaveBeenCalledExactlyOnceWith('u1', CARDS)
  })

  it.each([[null], [{ user: {} }]])('refuses the session %j before any read', async (session) => {
    mockAuth.mockResolvedValue(session)
    await expect(confirmProposedSeriesChanges(CARDS)).resolves.toEqual({ error: 'Unauthorized' })
    expect(confirmSeriesChanges).not.toHaveBeenCalled()
  })
})
