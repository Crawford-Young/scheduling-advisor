import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getConnection: vi.fn(), credentials: vi.fn() }))
vi.mock('@/server/connections/store', () => ({ getConnection: mocks.getConnection }))
vi.mock('@/server/outlook/config', () => ({ outlookCredentials: mocks.credentials }))

import { getOutlookConnection } from '@/server/queries/outlook-connection'

describe('getOutlookConnection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.credentials.mockReturnValue({ clientId: 'client', clientSecret: 'secret' })
  })

  it.each([
    ['not_connected', null],
    ['connected', { status: 'active' }],
    ['reconnect_needed', { status: 'reconnect_needed' }],
  ])('%s for %j', async (expected, connection) => {
    mocks.getConnection.mockResolvedValue(connection)
    expect(await getOutlookConnection('u1')).toBe(expected)
    expect(mocks.getConnection).toHaveBeenCalledWith('u1', 'outlook')
  })

  it('is null while Outlook is off, reading nothing', async () => {
    mocks.credentials.mockReturnValue(null)
    expect(await getOutlookConnection('u1')).toBeNull()
    expect(mocks.getConnection).not.toHaveBeenCalled()
  })
})
