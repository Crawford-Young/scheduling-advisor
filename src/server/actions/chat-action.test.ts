import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#52: the card's Confirm calls this 'use server' action. It is a
// client-callable POST, so identity comes only from auth() inside it, never
// from the input; the plain module rechecks and writes.

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/chat-action-writes', () => ({ confirmChatAction: vi.fn() }))

import { auth } from '@/auth'
import { confirmChatAction } from '@/server/chat-action-writes'
import { confirmProposedAction } from '@/server/actions/chat-action'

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
    vi.mocked(confirmChatAction).mockResolvedValue({ error: 'That event changed.' })
    await expect(confirmProposedAction(INPUT)).resolves.toEqual({ error: 'That event changed.' })
  })
})
