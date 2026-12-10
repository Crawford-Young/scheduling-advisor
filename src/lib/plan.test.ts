import { describe, expect, it } from 'vitest'
import { isActivePlan } from '@/lib/plan'

describe('isActivePlan', () => {
  it.each(['starter', 'growth', 'pro', 'comped'] as const)('counts %s as active', (plan) => {
    expect(isActivePlan(plan)).toBe(true)
  })

  it('counts no plan (never paid, or lapsed) as inactive', () => {
    expect(isActivePlan(null)).toBe(false)
  })
})
