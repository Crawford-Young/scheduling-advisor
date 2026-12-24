import { beforeEach, describe, expect, it, vi } from 'vitest'

// Settings → Delete account. The typed text is client input; whose account it
// is never is: that comes from auth() inside the action.

const { mockDelete, mockLimit } = vi.hoisted(() => ({ mockDelete: vi.fn(), mockLimit: vi.fn() }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/server/account-delete/delete-account', () => ({ deleteAccount: mockDelete }))

import { auth } from '@/auth'
import { deleteMyAccount } from './account'

const USER_ID = 'user-1'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  mockLimit.mockResolvedValue({ success: true })
  mockDelete.mockResolvedValue({ status: 'deleted' })
})

describe('deleteMyAccount', () => {
  it('refuses a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await deleteMyAccount('ada')).toEqual({ error: 'Unauthorized' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('refuses a caller over the limit', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await deleteMyAccount('ada')).toEqual({ error: 'Too many requests' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('works while the limiter is down', async () => {
    mockLimit.mockRejectedValueOnce(new Error('down'))
    expect(await deleteMyAccount('ada')).toEqual({ status: 'deleted' })
  })

  it.each([
    ['nothing', undefined],
    ['an object naming a user', { typed: 'ada', userId: 'someone-else' }],
    ['a page of text', 'a'.repeat(101)],
  ])('refuses %s as the typed text', async (_name, input) => {
    expect(await deleteMyAccount(input)).toEqual({ error: 'Invalid input' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("deletes the session user's account and passes its answer on", async () => {
    const answer = { status: 'billing_failed', ended: 'none' }
    mockDelete.mockResolvedValueOnce(answer)
    expect(await deleteMyAccount(' Ada ')).toEqual(answer)
    expect(mockDelete).toHaveBeenCalledWith(USER_ID, ' Ada ')
  })
})
