import { describe, expect, it, vi } from 'vitest'

const keepPrivateOffersMock = vi.fn()
vi.mock('@/server/core/sharing-choices', () => ({ keepPrivateOffers: keepPrivateOffersMock }))

describe('getKeepPrivateOffers', () => {
  it("answers for the user it is given, with the core's own set", async () => {
    const offers = new Set(['evt-1'])
    keepPrivateOffersMock.mockResolvedValue(offers)
    const { getKeepPrivateOffers } = await import('./keep-private')

    await expect(getKeepPrivateOffers('user-1')).resolves.toBe(offers)
    expect(keepPrivateOffersMock).toHaveBeenCalledWith('user-1')
  })
})
