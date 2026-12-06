import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { PromotionStore } from '@/server/promotion-store'

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
// The module binds the database store at import; these tests drive the service
// through an in-memory store instead.
vi.mock('@/server/promotion-store', () => ({ dbPromotionStore: {} }))

import { reportError } from '@/lib/report-error'
import { createPromotionService } from '@/server/promotions'

const NOW = 1_000
const HOUR = 60

interface FakePromotion {
  readonly id: string
  readonly kind: 'signup' | 'code'
  readonly code: string | null
  readonly label: string
  readonly tokens: number
  readonly startsAt: number
  readonly endsAt: number
  readonly maxGrants: number | null
}

interface FakeGrant {
  readonly userId: string
  readonly promotionId: string
  readonly ledgerEntryId: string
}

interface LedgerRow {
  readonly id: string
  readonly userId: string
  readonly amount: number
}

/** Deterministic PRNG (mulberry32), so a failing interleaving can be replayed by its seed. */
function prng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface FakeOptions {
  /** Each store call yields this many microtasks first (random per call), interleaving callers. */
  readonly jitter?: () => number
  /**
   * The real claim's cap pre-check reads a snapshot, so concurrent claims can
   * all pass it. `false` models the worst case: every claim ignores the cap.
   */
  readonly claimChecksCap?: boolean
}

/**
 * An in-memory PromotionStore with the same per-statement semantics as the
 * SQL one: each call is atomic, and nothing spans two calls (no transactions).
 */
function fakeStore(promos: readonly FakePromotion[], options: FakeOptions = {}) {
  const grants: FakeGrant[] = []
  const ledger: LedgerRow[] = []
  let failCredits = 0
  let failNext: keyof PromotionStore | null = null
  const claimChecksCap = options.claimChecksCap ?? true

  async function yieldTicks(method: keyof PromotionStore): Promise<void> {
    const ticks = options.jitter?.() ?? 0
    for (let i = 0; i < ticks; i++) await Promise.resolve()
    if (failNext === method) {
      failNext = null
      throw new Error(`${method} failed`)
    }
  }
  const findPromo = (id: string) => promos.find((p) => p.id === id)
  const findGrant = (userId: string, promotionId: string) =>
    grants.find((g) => g.userId === userId && g.promotionId === promotionId)
  const isCredited = (g: FakeGrant) => ledger.some((row) => row.id === g.ledgerEntryId)
  const countFor = (promotionId: string) =>
    grants.filter((g) => g.promotionId === promotionId).length
  const active = (p: FakePromotion) => p.startsAt <= NOW && NOW < p.endsAt

  const store: PromotionStore = {
    async claim(userId, promotionId, ledgerEntryId) {
      await yieldTicks('claim')
      const promo = findPromo(promotionId)
      if (!promo || !active(promo)) return false
      if (claimChecksCap && promo.maxGrants !== null && countFor(promotionId) >= promo.maxGrants)
        return false
      if (findGrant(userId, promotionId)) return false
      grants.push({ userId, promotionId, ledgerEntryId })
      return true
    },
    async withinCap(promotionId) {
      await yieldTicks('withinCap')
      const promo = findPromo(promotionId)
      if (!promo) return false
      return promo.maxGrants === null || countFor(promotionId) <= promo.maxGrants
    },
    async release(userId, promotionId) {
      await yieldTicks('release')
      const grant = findGrant(userId, promotionId)
      if (grant && !isCredited(grant)) grants.splice(grants.indexOf(grant), 1)
    },
    async credit(userId, promotionId) {
      await yieldTicks('credit')
      if (failCredits > 0) {
        failCredits -= 1
        throw new Error('credit failed')
      }
      const grant = findGrant(userId, promotionId)
      if (!grant || isCredited(grant)) return
      ledger.push({ id: grant.ledgerEntryId, userId, amount: findPromo(promotionId)!.tokens })
    },
    async grantState(userId, promotionId) {
      await yieldTicks('grantState')
      const grant = findGrant(userId, promotionId)
      if (!grant) return null
      return isCredited(grant) ? 'credited' : 'uncredited'
    },
    async uncreditedPromotionIds(userId) {
      await yieldTicks('uncreditedPromotionIds')
      return grants.filter((g) => g.userId === userId && !isCredited(g)).map((g) => g.promotionId)
    },
    async activeSignupPromotionIds() {
      await yieldTicks('activeSignupPromotionIds')
      return promos.filter((p) => p.kind === 'signup' && active(p)).map((p) => p.id)
    },
    async findCodePromotionId(code) {
      await yieldTicks('findCodePromotionId')
      const lower = code.toLowerCase()
      return promos.find((p) => p.kind === 'code' && p.code?.toLowerCase() === lower)?.id ?? null
    },
    async activeSignupDeal() {
      await yieldTicks('activeSignupDeal')
      const open = promos
        .filter((p) => p.kind === 'signup' && active(p))
        .filter((p) => p.maxGrants === null || countFor(p.id) < p.maxGrants)
        .sort((a, b) => a.endsAt - b.endsAt)
      const soonest = open[0]
      return soonest ? { label: soonest.label, tokens: soonest.tokens } : null
    },
  }
  return {
    store,
    grants,
    ledger,
    failCreditTimes(n: number) {
      failCredits = n
    },
    failOnce(method: keyof PromotionStore) {
      failNext = method
    },
  }
}

const deal = (overrides: Partial<FakePromotion> = {}): FakePromotion => ({
  id: 'p-signup',
  kind: 'signup',
  code: null,
  label: 'Launch week',
  tokens: 50,
  startsAt: NOW - HOUR,
  endsAt: NOW + HOUR,
  maxGrants: null,
  ...overrides,
})

let nextId = 0
const newId = () => `ledger-${(nextId += 1)}`

beforeEach(() => {
  vi.clearAllMocks()
  nextId = 0
})

describe('grant', () => {
  it('records the grant and writes one promotion credit of the deal’s tokens', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('granted')

    expect(fake.grants).toEqual([
      { userId: 'u1', promotionId: 'p-signup', ledgerEntryId: 'ledger-1' },
    ])
    expect(fake.ledger).toEqual([{ id: 'ledger-1', userId: 'u1', amount: 50 }])
  })

  it('is idempotent: a second grant to the same user credits nothing more', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)

    await service.grant('u1', 'p-signup')
    await expect(service.grant('u1', 'p-signup')).resolves.toBe('already_granted')
    await expect(
      Promise.all([service.grant('u1', 'p-signup'), service.grant('u1', 'p-signup')]),
    ).resolves.toEqual(['already_granted', 'already_granted'])

    expect(fake.ledger).toHaveLength(1)
  })

  it('credits concurrent first grants to the same user exactly once', async () => {
    const random = prng(7)
    const fake = fakeStore([deal()], { jitter: () => Math.floor(random() * 4) })
    const service = createPromotionService(fake.store, newId)

    const outcomes = await Promise.all([
      service.grant('u1', 'p-signup'),
      service.grant('u1', 'p-signup'),
      service.grant('u1', 'p-signup'),
    ])

    expect(fake.ledger).toHaveLength(1)
    expect(outcomes).toContain('granted')
  })

  it.each([
    ['unknown', 'p-missing', [deal()]],
    ['not started', 'p-signup', [deal({ startsAt: NOW + 1 })]],
    ['ended', 'p-signup', [deal({ endsAt: NOW })]],
  ] as const)('refuses a %s promotion without writing anything', async (_, id, promos) => {
    const fake = fakeStore(promos)
    const service = createPromotionService(fake.store, newId)

    await expect(service.grant('u1', id)).resolves.toBe('not_available')
    expect(fake.grants).toEqual([])
    expect(fake.ledger).toEqual([])
  })

  it('refuses once the cap is reached', async () => {
    const fake = fakeStore([deal({ maxGrants: 2 })])
    const service = createPromotionService(fake.store, newId)

    await service.grant('u1', 'p-signup')
    await service.grant('u2', 'p-signup')
    await expect(service.grant('u3', 'p-signup')).resolves.toBe('not_available')

    expect(fake.ledger.map((row) => row.userId)).toEqual(['u1', 'u2'])
  })
})

describe('the cap under concurrent claims (no transactions)', () => {
  it('refuses a claim that raced past the pre-check onto the last slot', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store, newId)
    // u1's claim landed but its request died before it verified; u2 then
    // counts 2 > 1 and releases its own row.
    await fake.store.claim('u1', 'p-signup', 'held-1')
    const outcome = await service.grant('u2', 'p-signup')

    expect(outcome).toBe('not_available')
    expect(fake.grants.map((g) => g.userId)).toEqual(['u1'])
    expect(fake.ledger).toEqual([])
    // u1's next sign-in re-verifies (1 <= 1) and credits the slot it holds.
    await service.healPromotionGrants('u1')
    expect(fake.ledger).toEqual([{ id: 'held-1', userId: 'u1', amount: 50 }])
  })

  it('never credits both of two claims that landed before either verified', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store, newId)
    await fake.store.claim('u1', 'p-signup', 'held-1')
    await fake.store.claim('u2', 'p-signup', 'held-2')

    // A verify that counts 2 > 1 gives its slot up: under-grant, never over.
    await Promise.all([service.healPromotionGrants('u1'), service.healPromotionGrants('u2')])

    expect(fake.ledger.length).toBeLessThanOrEqual(1)
    expect(fake.grants.map((g) => g.ledgerEntryId)).toEqual(fake.ledger.map((row) => row.id))
  })

  it('never credits more grants than the cap, whatever the interleaving', async () => {
    const CAP = 3
    const USERS = 12
    let grantedAnywhere = 0
    for (let seed = 1; seed <= 200; seed++) {
      const random = prng(seed)
      const fake = fakeStore([deal({ maxGrants: CAP })], {
        jitter: () => Math.floor(random() * 6),
        claimChecksCap: false,
      })
      const service = createPromotionService(fake.store, newId)
      const users = Array.from({ length: USERS }, (_, i) => `u${i}`)

      const outcomes = await Promise.all(users.map((u) => service.grant(u, 'p-signup')))

      const credited = fake.ledger.map((row) => row.userId)
      expect(credited.length, `seed ${seed}`).toBeLessThanOrEqual(CAP)
      expect(new Set(credited).size).toBe(credited.length)
      // Exactly the users told "granted" were credited; a refused claim left no row.
      expect(users.filter((_, i) => outcomes[i] === 'granted').sort()).toEqual([...credited].sort())
      expect(fake.grants.map((g) => g.userId).sort()).toEqual([...credited].sort())
      grantedAnywhere += credited.length
    }
    expect(grantedAnywhere).toBeGreaterThan(0)
  })
})

describe('a failed credit', () => {
  it('leaves a detectable uncredited grant, reports, and heals once on the next sign-in', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)
    fake.failCreditTimes(1)

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)
    await expect(fake.store.grantState('u1', 'p-signup')).resolves.toBe('uncredited')
    expect(fake.ledger).toEqual([])

    await service.healPromotionGrants('u1')
    await service.healPromotionGrants('u1')

    expect(fake.ledger).toEqual([{ id: 'ledger-1', userId: 'u1', amount: 50 }])
  })

  it('heals when the same code is redeemed again', async () => {
    const fake = fakeStore([deal({ id: 'p-code', kind: 'code', code: 'LAUNCH' })])
    const service = createPromotionService(fake.store, newId)
    fake.failCreditTimes(1)

    await expect(service.redeemPromotionCode('u1', 'LAUNCH')).resolves.toBe('failed')
    await expect(service.redeemPromotionCode('u1', 'launch')).resolves.toBe('granted')
    await expect(service.redeemPromotionCode('u1', 'LAUNCH')).resolves.toBe('already_granted')

    expect(fake.ledger).toHaveLength(1)
  })

  it('still heals after the deal has ended: the grant was made inside the window', async () => {
    const promo = deal()
    const fake = fakeStore([promo])
    const service = createPromotionService(fake.store, newId)
    fake.failCreditTimes(1)
    await service.grant('u1', 'p-signup')

    // The window closes before the next sign-in.
    Object.assign(promo, { endsAt: NOW })
    await service.healPromotionGrants('u1')

    expect(fake.ledger).toHaveLength(1)
  })

  it('reports a cap check that throws after the claim, and the heal finishes it', async () => {
    const fake = fakeStore([deal({ maxGrants: 5 })])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('withinCap')

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)

    await service.healPromotionGrants('u1')
    expect(fake.ledger).toHaveLength(1)
  })

  it('reports a claim that throws, writing nothing', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('claim')

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(fake.grants).toEqual([])
  })
})

describe('grantSignupPromotions', () => {
  it('grants every active signup promotion once, and no code or inactive deal', async () => {
    const fake = fakeStore([
      deal({ id: 'a' }),
      deal({ id: 'b', tokens: 20 }),
      deal({ id: 'c', kind: 'code', code: 'X' }),
      deal({ id: 'd', endsAt: NOW - 1, startsAt: NOW - HOUR }),
    ])
    const service = createPromotionService(fake.store, newId)

    await service.grantSignupPromotions('u1')
    await service.grantSignupPromotions('u1')

    expect(fake.ledger.map((row) => row.amount)).toEqual([50, 20])
  })

  it('does nothing while no signup deal is active', async () => {
    const fake = fakeStore([])
    const service = createPromotionService(fake.store, newId)

    await service.grantSignupPromotions('u1')

    expect(fake.grants).toEqual([])
  })

  it('never throws: a failing lookup is reported so sign-in carries on', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('activeSignupPromotionIds')

    await expect(service.grantSignupPromotions('u1')).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('healPromotionGrants', () => {
  it('releases, not credits, an uncredited grant that is over the cap', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store, newId)
    await service.grant('u1', 'p-signup')
    // A claim whose request died before it verified, now over the cap.
    await fake.store.claim('u2', 'p-signup', 'stray')

    await service.healPromotionGrants('u2')

    expect(fake.grants.map((g) => g.userId)).toEqual(['u1'])
    expect(fake.ledger.map((row) => row.userId)).toEqual(['u1'])
  })

  it('never throws: a failing lookup is reported so sign-in carries on', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('uncreditedPromotionIds')

    await expect(service.healPromotionGrants('u1')).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('redeemPromotionCode', () => {
  const codeDeal = deal({ id: 'p-code', kind: 'code', code: 'Launch-Week' })

  it('grants a code deal matched case-insensitively', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, newId)

    await expect(service.redeemPromotionCode('u1', 'LAUNCH-week')).resolves.toBe('granted')
    expect(fake.ledger).toHaveLength(1)
  })

  it('reads an unknown code as not available', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, newId)

    await expect(service.redeemPromotionCode('u1', 'nope')).resolves.toBe('not_available')
  })

  it('reports a failing lookup as failed', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('findCodePromotionId')

    await expect(service.redeemPromotionCode('u1', 'Launch-Week')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('getActiveSignupDeal', () => {
  it('is the soonest-ending active signup deal with room under its cap', async () => {
    const fake = fakeStore([
      deal({ id: 'later', label: 'Spring', endsAt: NOW + 3 * HOUR }),
      deal({ id: 'full', label: 'Full', endsAt: NOW + HOUR, maxGrants: 1 }),
      deal({ id: 'soon', label: 'Launch week', tokens: 80, endsAt: NOW + 2 * HOUR }),
      deal({ id: 'ended', label: 'Old', endsAt: NOW }),
      deal({ id: 'code', kind: 'code', code: 'X', label: 'Code', endsAt: NOW + 1 }),
    ])
    const service = createPromotionService(fake.store, newId)
    await service.grant('u1', 'full')

    await expect(service.getActiveSignupDeal()).resolves.toEqual({
      label: 'Launch week',
      tokens: 80,
    })
  })

  it('is null while no signup deal is active', async () => {
    const service = createPromotionService(fakeStore([deal({ endsAt: NOW })]).store, newId)
    await expect(service.getActiveSignupDeal()).resolves.toBeNull()
  })

  it('never throws: a failing read is reported and shows no deal', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, newId)
    fake.failOnce('activeSignupDeal')

    await expect(service.getActiveSignupDeal()).resolves.toBeNull()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('the module exports', () => {
  it('binds the service to the database store', async () => {
    const mod = await import('@/server/promotions')
    expect(typeof mod.grantSignupPromotions).toBe('function')
    expect(typeof mod.healPromotionGrants).toBe('function')
    expect(typeof mod.redeemPromotionCode).toBe('function')
    expect(typeof mod.getActiveSignupDeal).toBe('function')
  })
})
