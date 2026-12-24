import { beforeEach, describe, expect, it, vi } from 'vitest'

// The 'use server' wrapper (cybond-specs#2): identity comes from the session
// only, and the core's answer is passed on as it is.

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())
const mockSaveFor = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/server/core/session-plan', () => ({ saveSessionPlanFor: mockSaveFor }))

import { saveSessionPlan } from '@/server/actions/session-plan'

const INPUT = { eventId: 'event-a', base: null, plan: {}, userId: 'someone-else' }

beforeEach(() => {
  vi.resetAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'session-user' } })
  mockCheckRateLimit.mockResolvedValue('ok')
  mockSaveFor.mockResolvedValue({ data: { success: true } })
})

describe('saveSessionPlan', () => {
  it('calls the core as the session user, never as a user the input names', async () => {
    const result = await saveSessionPlan(INPUT)

    expect(result).toEqual({ data: { success: true } })
    expect(mockSaveFor).toHaveBeenCalledWith('session-user', INPUT)
    expect(mockCheckRateLimit).toHaveBeenCalledWith('session-user')
  })

  it('passes a refusal on unchanged', async () => {
    mockSaveFor.mockResolvedValue({ error: 'Not found' })

    expect(await saveSessionPlan(INPUT)).toEqual({ error: 'Not found' })
  })

  it('refuses a signed-out caller', async () => {
    mockAuth.mockResolvedValue(null)

    expect(await saveSessionPlan(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(mockSaveFor).not.toHaveBeenCalled()
  })

  it('refuses a rate limited caller', async () => {
    mockCheckRateLimit.mockResolvedValue('limited')

    expect(await saveSessionPlan(INPUT)).toEqual({ error: 'Too many requests' })
    expect(mockSaveFor).not.toHaveBeenCalled()
  })
})
