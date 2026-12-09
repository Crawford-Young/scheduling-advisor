import { beforeEach, describe, expect, it, vi } from 'vitest'

// Settings → Connected apps → Disconnect (cybond-specs#37, design note §7).
// The grant to revoke is client input; the user is never: it comes from
// auth() inside the action, and the store binds the UPDATE to that user.

const { mockRevoke, mockLimit } = vi.hoisted(() => ({
  mockRevoke: vi.fn(),
  mockLimit: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/oauth/store', () => ({ revokeConnection: mockRevoke }))

import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { revokeConnection } from './oauth-connections'

const USER_ID = 'user-1'
const GRANT_ID = '1a000000-0000-4000-8000-00000000001a'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  mockLimit.mockResolvedValue({ success: true })
  mockRevoke.mockResolvedValue(true)
})

describe('revokeConnection', () => {
  it('refuses a signed-out caller without touching the store', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await revokeConnection(GRANT_ID)).toEqual({ error: 'Unauthorized' })
    expect(mockRevoke).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['not a uuid', 'grant-1'],
    ['a number', 42],
    ['an object naming a user', { grantId: GRANT_ID, userId: 'someone-else' }],
    ['nothing', undefined],
  ])('refuses %s as the grant id', async (_name, input) => {
    expect(await revokeConnection(input)).toEqual({ error: 'Invalid input' })
    expect(mockRevoke).not.toHaveBeenCalled()
  })

  it("answers Not found for a grant the store does not revoke (another user's, or gone)", async () => {
    mockRevoke.mockResolvedValueOnce(false)
    expect(await revokeConnection(GRANT_ID)).toEqual({ error: 'Not found' })
    expect(mockRevoke).toHaveBeenCalledWith(USER_ID, GRANT_ID)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("revokes the session user's grant and refreshes Settings", async () => {
    expect(await revokeConnection(GRANT_ID)).toEqual({ ok: true })
    expect(mockRevoke).toHaveBeenCalledWith(USER_ID, GRANT_ID)
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it('refuses a caller over the shared limit', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await revokeConnection(GRANT_ID)).toEqual({ error: 'Too many requests' })
    expect(mockRevoke).not.toHaveBeenCalled()
  })

  it('still disconnects while the limiter is down (fails open)', async () => {
    mockLimit.mockRejectedValueOnce(new Error('upstash down'))
    expect(await revokeConnection(GRANT_ID)).toEqual({ ok: true })
    expect(mockRevoke).toHaveBeenCalledWith(USER_ID, GRANT_ID)
  })
})
