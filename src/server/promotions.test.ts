import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { PromotionStore } from '@/server/promotion-store'

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
// The module binds the database store at import; these tests drive the service
// through an in-memory store instead.
vi.mock('@/server/promotion-store', () => ({ dbPromotionStore: {} }))
// The key is an env value; the hash itself has its own tests.
vi.mock('@/server/deal-email-hash', () => ({ dealEmailHash: (email: string) => `hash:${email}` }))

import { reportError } from '@/lib/report-error'
import { uuidV5 } from '@/lib/uuid-v5'
import { createPromotionService, promotionLedgerId } from '@/server/promotions'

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

/** What stays of a deal an account had before it was deleted. */
interface FakeKeptGrant {
  readonly emailHash: string
  readonly promotionId: string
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
  /**
   * The real `credit` (INSERT..SELECT) and `release` (DELETE..NOT EXISTS) run
   * under READ COMMITTED: each reads first and writes later, and neither sees
   * the other's uncommitted write. When set, both await this between their
   * read and their write, so a test can hold one mid-flight while the other runs.
   */
  readonly betweenReadAndWrite?: (method: 'credit' | 'release') => Promise<void>
}

/**
 * An in-memory PromotionStore with the same per-statement semantics as the
 * SQL one: each call is atomic, and nothing spans two calls (no transactions).
 */
function fakeStore(promos: readonly FakePromotion[], options: FakeOptions = {}) {
  const grants: FakeGrant[] = []
  const kept: FakeKeptGrant[] = []
  const ledger: LedgerRow[] = []
  let failCredits = 0
  let failNext: keyof PromotionStore | null = null
  const capAnswers: boolean[] = []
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
    [...grants, ...kept].filter((g) => g.promotionId === promotionId).length
  const active = (p: FakePromotion) => p.startsAt <= NOW && NOW < p.endsAt
  /** The email had this deal before, or, for a signup deal, any signup deal. */
  const hadBefore = (promo: FakePromotion, emailHash: string) =>
    kept
      .filter((k) => k.emailHash === emailHash)
      .some(
        (k) =>
          k.promotionId === promo.id ||
          (promo.kind === 'signup' && findPromo(k.promotionId)?.kind === 'signup'),
      )

  const store: PromotionStore = {
    async signInEmail(userId) {
      await yieldTicks('signInEmail')
      return emailOf(userId)
    },
    async claim(userId, promotionId, ledgerEntryId, emailHash) {
      await yieldTicks('claim')
      const promo = findPromo(promotionId)
      if (!promo || !active(promo) || hadBefore(promo, emailHash)) return false
      if (claimChecksCap && promo.maxGrants !== null && countFor(promotionId) >= promo.maxGrants)
        return false
      if (findGrant(userId, promotionId)) return false
      grants.push({ userId, promotionId, ledgerEntryId })
      return true
    },
    async withinCap(promotionId) {
      await yieldTicks('withinCap')
      const scripted = capAnswers.shift()
      if (scripted !== undefined) return scripted
      const promo = findPromo(promotionId)
      if (!promo) return false
      return promo.maxGrants === null || countFor(promotionId) <= promo.maxGrants
    },
    async release(userId, promotionId) {
      await yieldTicks('release')
      const grant = findGrant(userId, promotionId)
      if (!grant || isCredited(grant)) return
      await options.betweenReadAndWrite?.('release')
      // The DELETE's row is still there (only the release removes it).
      grants.splice(grants.indexOf(grant), 1)
    },
    async credit(userId, promotionId) {
      await yieldTicks('credit')
      if (failCredits > 0) {
        failCredits -= 1
        throw new Error('credit failed')
      }
      const grant = findGrant(userId, promotionId)
      if (!grant || isCredited(grant)) return
      await options.betweenReadAndWrite?.('credit')
      // ON CONFLICT (id) DO NOTHING: the unique id is checked at write time.
      if (ledger.some((row) => row.id === grant.ledgerEntryId)) return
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
    async grantedSignupDeal(userId) {
      await yieldTicks('grantedSignupDeal')
      const [soonest] = promos
        .filter((p) => p.kind === 'signup' && active(p) && findGrant(userId, p.id))
        .sort((a, b) => a.endsAt - b.endsAt)
      return soonest ? { label: soonest.label, tokens: soonest.tokens } : null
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
    kept,
    ledger,
    /** Deletes the user's account: the credited grants stay as hashes, the rest goes. */
    deleteAccount(userId: string) {
      for (const grant of grants.filter((g) => g.userId === userId)) {
        if (isCredited(grant))
          kept.push({ emailHash: hashOf(userId), promotionId: grant.promotionId })
        grants.splice(grants.indexOf(grant), 1)
      }
    },
    failCreditTimes(n: number) {
      failCredits = n
    },
    failOnce(method: keyof PromotionStore) {
      failNext = method
    },
    /** The next `withinCap` calls answer these, in order, whatever the count. */
    answerWithinCap(...answers: boolean[]) {
      capAnswers.push(...answers)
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

/** `ada#2` is the account `ada` signs up with after the first one is gone: same address. */
const emailOf = (userId: string) => `${userId.split('#')[0]}@example.test`
const hashOf = (userId: string) => `hash:${emailOf(userId)}`

// Readable stand-ins for the derived ids: one per (user, promotion), like production's.
const ledgerId = (userId: string, promotionId: string) => `ledger-${promotionId}-${userId}`

beforeEach(() => {
  vi.clearAllMocks()
})

describe('grant', () => {
  it('records the grant and writes one promotion credit of the deal’s tokens', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('granted')

    expect(fake.grants).toEqual([
      { userId: 'u1', promotionId: 'p-signup', ledgerEntryId: 'ledger-p-signup-u1' },
    ])
    expect(fake.ledger).toEqual([{ id: 'ledger-p-signup-u1', userId: 'u1', amount: 50 }])
  })

  it('is idempotent: a second grant to the same user credits nothing more', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)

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
    const service = createPromotionService(fake.store, ledgerId)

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
    const service = createPromotionService(fake.store, ledgerId)

    await expect(service.grant('u1', id)).resolves.toBe('not_available')
    expect(fake.grants).toEqual([])
    expect(fake.ledger).toEqual([])
  })

  it('refuses once the cap is reached', async () => {
    const fake = fakeStore([deal({ maxGrants: 2 })])
    const service = createPromotionService(fake.store, ledgerId)

    await service.grant('u1', 'p-signup')
    await service.grant('u2', 'p-signup')
    await expect(service.grant('u3', 'p-signup')).resolves.toBe('not_available')

    expect(fake.ledger.map((row) => row.userId)).toEqual(['u1', 'u2'])
  })
})

describe('the cap under concurrent claims (no transactions)', () => {
  it('refuses a claim that raced past the pre-check onto the last slot', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store, ledgerId)
    // u1's claim landed but its request died before it verified; u2 then
    // counts 2 > 1 and releases its own row.
    await fake.store.claim('u1', 'p-signup', 'held-1', hashOf('u1'))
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
    const service = createPromotionService(fake.store, ledgerId)
    await fake.store.claim('u1', 'p-signup', 'held-1', hashOf('u1'))
    await fake.store.claim('u2', 'p-signup', 'held-2', hashOf('u2'))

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
      const service = createPromotionService(fake.store, ledgerId)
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

/** Resolves every waiter once `count` callers have arrived (both sides are mid-flight). */
function barrier(count: number): () => Promise<void> {
  let arrived = 0
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return async () => {
    arrived += 1
    if (arrived === count) open()
    await opened
  }
}

describe('a release racing a credit for the same user', () => {
  it('credits one user once when a re-claim follows a release that raced its credit', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { betweenReadAndWrite: barrier(2) })
    // The default ledger ids, as production uses them.
    const service = createPromotionService(fake.store)
    fake.failCreditTimes(1)
    await service.grant('u1', 'p-signup')

    // Two settles for u1 (two sign-ins at once) get different cap answers: one
    // credits, the other releases, and each commits while the other is in
    // flight. The credit lands; the grant row is gone.
    fake.answerWithinCap(true, false)
    await Promise.all([service.healPromotionGrants('u1'), service.healPromotionGrants('u1')])
    expect(fake.grants).toEqual([])
    expect(fake.ledger).toHaveLength(1)

    // The free (user, promotion) key lets u1 claim again: the new grant must
    // carry the same ledger id, so the second credit is a no-op.
    await service.grant('u1', 'p-signup')

    expect(fake.ledger).toHaveLength(1)
    expect(fake.grants.map((g) => g.ledgerEntryId)).toEqual(fake.ledger.map((row) => row.id))
  })

  it('gives every claim of one (user, promotion) the same ledger id by default', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store)
    await fake.store.claim('u0', 'p-signup', 'held-0', hashOf('u0'))
    // Over the cap: u1's row is released, so a later claim inserts it again.
    await expect(service.grant('u1', 'p-signup')).resolves.toBe('not_available')
    const ids: string[] = []
    const claim = fake.store.claim
    fake.store.claim = async (userId, promotionId, ledgerEntryId, emailHash) => {
      ids.push(ledgerEntryId)
      return claim(userId, promotionId, ledgerEntryId, emailHash)
    }
    await service.grant('u1', 'p-signup')
    await service.grant('u1', 'p-signup')
    await service.grant('u2', 'p-signup')

    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
  })
})

describe('promotionLedgerId', () => {
  const PROMOTION = '0b5f6a2c-1d3e-4f70-8a9b-c0d1e2f3a4b5'

  it('is a version 5 UUID fixed by the (user, promotion) pair', () => {
    const id = promotionLedgerId('user-1', PROMOTION)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(promotionLedgerId('user-1', PROMOTION)).toBe(id)
    expect(promotionLedgerId('user-2', PROMOTION)).not.toBe(id)
    expect(promotionLedgerId('user-1', uuidV5(PROMOTION, 'other'))).not.toBe(id)
  })
})

describe('a failed credit', () => {
  it('leaves a detectable uncredited grant, reports, and heals once on the next sign-in', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failCreditTimes(1)

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)
    await expect(fake.store.grantState('u1', 'p-signup')).resolves.toBe('uncredited')
    expect(fake.ledger).toEqual([])

    await service.healPromotionGrants('u1')
    await service.healPromotionGrants('u1')

    expect(fake.ledger).toEqual([{ id: 'ledger-p-signup-u1', userId: 'u1', amount: 50 }])
  })

  it('heals when the same code is redeemed again', async () => {
    const fake = fakeStore([deal({ id: 'p-code', kind: 'code', code: 'LAUNCH' })])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failCreditTimes(1)

    await expect(service.redeemPromotionCode('u1', 'LAUNCH')).resolves.toBe('failed')
    await expect(service.redeemPromotionCode('u1', 'launch')).resolves.toBe('granted')
    await expect(service.redeemPromotionCode('u1', 'LAUNCH')).resolves.toBe('already_granted')

    expect(fake.ledger).toHaveLength(1)
  })

  it('still heals after the deal has ended: the grant was made inside the window', async () => {
    const promo = deal()
    const fake = fakeStore([promo])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failCreditTimes(1)
    await service.grant('u1', 'p-signup')

    // The window closes before the next sign-in.
    Object.assign(promo, { endsAt: NOW })
    await service.healPromotionGrants('u1')

    expect(fake.ledger).toHaveLength(1)
  })

  it('reports a cap check that throws after the claim, and the heal finishes it', async () => {
    const fake = fakeStore([deal({ maxGrants: 5 })])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('withinCap')

    await expect(service.grant('u1', 'p-signup')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)

    await service.healPromotionGrants('u1')
    expect(fake.ledger).toHaveLength(1)
  })

  it('reports a claim that throws, writing nothing', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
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
    const service = createPromotionService(fake.store, ledgerId)

    await service.grantSignupPromotions('u1')
    await service.grantSignupPromotions('u1')

    expect(fake.ledger.map((row) => row.amount)).toEqual([50, 20])
  })

  it('does nothing while no signup deal is active', async () => {
    const fake = fakeStore([])
    const service = createPromotionService(fake.store, ledgerId)

    await service.grantSignupPromotions('u1')

    expect(fake.grants).toEqual([])
  })

  it('never throws: a failing lookup is reported so sign-in carries on', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('activeSignupPromotionIds')

    await expect(service.grantSignupPromotions('u1')).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('one signup deal per sign-in email', () => {
  const code = deal({ id: 'p-code', kind: 'code', code: 'LAUNCH', tokens: 20 })

  it('gives no signup deal, the same or a later one, to an email that had one', async () => {
    const promos = [deal()]
    const fake = fakeStore(promos)
    const service = createPromotionService(fake.store, ledgerId)
    await service.grantSignupPromotions('ada')
    fake.deleteAccount('ada')
    promos.push(deal({ id: 'p-later' }))

    await service.grantSignupPromotions('ada#2')
    await service.grantSignupPromotions('ben')

    expect(fake.grants.map((g) => [g.userId, g.promotionId])).toEqual([
      ['ben', 'p-signup'],
      ['ben', 'p-later'],
    ])
    expect(reportError).not.toHaveBeenCalled()
  })

  it('refuses the same code again, and still takes another one', async () => {
    const other = deal({ id: 'p-other', kind: 'code', code: 'SPRING' })
    const fake = fakeStore([deal(), code, other])
    const service = createPromotionService(fake.store, ledgerId)
    await service.grantSignupPromotions('ada')
    await service.redeemPromotionCode('ada', 'LAUNCH')
    fake.deleteAccount('ada')

    await expect(service.redeemPromotionCode('ada#2', 'LAUNCH')).resolves.toBe('not_available')
    await expect(service.redeemPromotionCode('ada#2', 'SPRING')).resolves.toBe('granted')
  })

  it('counts the grants of deleted accounts in the limit', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })])
    const service = createPromotionService(fake.store, ledgerId)
    await service.grantSignupPromotions('ada')
    fake.deleteAccount('ada')

    await expect(service.grant('ben', 'p-signup')).resolves.toBe('not_available')
    await expect(service.getActiveSignupDeal()).resolves.toBeNull()
  })

  it('has nothing to finish at sign-in for an account that was refused', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    await service.grantSignupPromotions('ada')
    fake.deleteAccount('ada')
    await service.grantSignupPromotions('ada#2')

    await service.healPromotionGrants('ada#2')

    expect(fake.grants).toEqual([])
  })

  it('claims with the hash of the email stored for the account', async () => {
    const fake = fakeStore([deal()])
    const claim = vi.spyOn(fake.store, 'claim')
    const hashEmail = vi.fn(() => 'the-hash')
    await createPromotionService(fake.store, ledgerId, hashEmail).grant('ada', 'p-signup')

    expect(hashEmail).toHaveBeenCalledExactlyOnceWith('ada@example.test')
    expect(claim).toHaveBeenCalledExactlyOnceWith(
      'ada',
      'p-signup',
      'ledger-p-signup-ada',
      'the-hash',
    )
  })

  it.each(['the email cannot be read', 'the email cannot be hashed'])(
    'gives no deal and lets the sign-up go on when %s',
    async (reason) => {
      const fake = fakeStore([deal()])
      const failing = (): string => {
        throw new Error('no key')
      }
      const unreadable = reason === 'the email cannot be read'
      if (unreadable) fake.failOnce('signInEmail')
      const service = createPromotionService(fake.store, ledgerId, unreadable ? undefined : failing)

      await expect(service.grantSignupPromotions('ada')).resolves.toBeUndefined()

      expect(fake.grants).toEqual([])
      expect(reportError).toHaveBeenCalledTimes(1)
    },
  )
})

describe('healPromotionGrants', () => {
  it('releases, not credits, an uncredited grant that is over the cap', async () => {
    const fake = fakeStore([deal({ maxGrants: 1 })], { claimChecksCap: false })
    const service = createPromotionService(fake.store, ledgerId)
    await service.grant('u1', 'p-signup')
    // A claim whose request died before it verified, now over the cap.
    await fake.store.claim('u2', 'p-signup', 'stray', hashOf('u2'))

    await service.healPromotionGrants('u2')

    expect(fake.grants.map((g) => g.userId)).toEqual(['u1'])
    expect(fake.ledger.map((row) => row.userId)).toEqual(['u1'])
  })

  it('never throws: a failing lookup is reported so sign-in carries on', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('uncreditedPromotionIds')

    await expect(service.healPromotionGrants('u1')).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('redeemPromotionCode', () => {
  const codeDeal = deal({ id: 'p-code', kind: 'code', code: 'Launch-Week' })

  it('grants a code deal matched case-insensitively', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, ledgerId)

    await expect(service.redeemPromotionCode('u1', 'LAUNCH-week')).resolves.toBe('granted')
    expect(fake.ledger).toHaveLength(1)
  })

  it('reads an unknown code as not available', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, ledgerId)

    await expect(service.redeemPromotionCode('u1', 'nope')).resolves.toBe('not_available')
  })

  it('reports a failing lookup as failed', async () => {
    const fake = fakeStore([codeDeal])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('findCodePromotionId')

    await expect(service.redeemPromotionCode('u1', 'Launch-Week')).resolves.toBe('failed')
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

// How long a redeem takes follows the number of statements it runs (one per
// store call), so every "not valid" answer must run the same sequence, or the
// timing tells which codes exist.
describe('redeeming a code that is not valid costs the same whatever the reason', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const codeDeal = (overrides: Partial<FakePromotion> = {}): FakePromotion =>
    deal({ id: 'p-code', kind: 'code', code: 'LAUNCH', ...overrides })

  interface StoreCall {
    readonly method: string
    readonly args: readonly unknown[]
  }

  /** Records every store call, in order, into `calls`. */
  function recorded(store: PromotionStore): { store: PromotionStore; calls: StoreCall[] } {
    const calls: StoreCall[] = []
    const wrapped = Object.fromEntries(
      Object.entries(store).map(([method, run]) => [
        method,
        (...args: unknown[]) => {
          calls.push({ method, args })
          return (run as (...a: unknown[]) => unknown)(...args)
        },
      ]),
    ) as unknown as PromotionStore
    return { store: wrapped, calls }
  }

  async function methodsForUnknownCode(): Promise<string[]> {
    const fake = fakeStore([codeDeal()])
    const { store, calls } = recorded(fake.store)
    const service = createPromotionService(store)

    await expect(service.redeemPromotionCode('u1', 'nope')).resolves.toBe('not_available')
    expect(fake.grants).toEqual([])
    expect(fake.ledger).toEqual([])
    return calls.map((call) => call.method)
  }

  it.each([
    ['not started', { startsAt: NOW + 1 }],
    ['ended', { endsAt: NOW }],
    ['over its cap', { maxGrants: 1 }],
    ['given to this email before', {}],
  ] as const)(
    'a code that is %s runs the same store calls as an unknown one',
    async (why, state) => {
      const fake = fakeStore([codeDeal(state)])
      const { store, calls } = recorded(fake.store)
      const service = createPromotionService(store)
      // Takes the one slot of the capped deal; refused by the window otherwise.
      await service.redeemPromotionCode('u0', 'LAUNCH')
      if (why === 'given to this email before')
        fake.kept.push({ emailHash: hashOf('u1'), promotionId: 'p-code' })
      calls.length = 0

      await expect(service.redeemPromotionCode('u1', 'LAUNCH')).resolves.toBe('not_available')

      expect(calls.map((call) => call.method)).toEqual(await methodsForUnknownCode())
    },
  )

  it('probes one fixed, well-formed promotion id for every unknown code', async () => {
    const fake = fakeStore([codeDeal()])
    const { store, calls } = recorded(fake.store)
    const service = createPromotionService(store)

    await service.redeemPromotionCode('u1', 'nope')
    await service.redeemPromotionCode('u2', 'other-code')

    // Every call after the lookup names a promotion: (userId, promotionId, ...).
    const probed = calls
      .filter((call) => call.method === 'claim' || call.method === 'grantState')
      .map((call) => call.args[1])
    expect(probed.length).toBeGreaterThan(0)
    expect(new Set(probed).size).toBe(1)
    // The column is a uuid: anything else is a database error, not a miss.
    expect(probed[0]).toMatch(UUID)
    expect(fake.grants).toEqual([])
  })

  it.each(['signInEmail', 'claim', 'grantState'] as const)(
    'answers a failing %s on an unknown code like one on a real code: failed, reported',
    async (method) => {
      const fake = fakeStore([codeDeal()])
      const service = createPromotionService(fake.store)
      fake.failOnce(method)

      await expect(service.redeemPromotionCode('u1', 'nope')).resolves.toBe('failed')
      expect(reportError).toHaveBeenCalledTimes(1)
    },
  )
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
    const service = createPromotionService(fake.store, ledgerId)
    await service.grant('u1', 'full')

    await expect(service.getActiveSignupDeal()).resolves.toEqual({
      label: 'Launch week',
      tokens: 80,
    })
  })

  it('is null while no signup deal is active', async () => {
    const service = createPromotionService(fakeStore([deal({ endsAt: NOW })]).store, ledgerId)
    await expect(service.getActiveSignupDeal()).resolves.toBeNull()
  })

  it('never throws: a failing read is reported and shows no deal', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('activeSignupDeal')

    await expect(service.getActiveSignupDeal()).resolves.toBeNull()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('getGrantedSignupDeal', () => {
  it('is the soonest-ending signup deal the account has a grant of, full or not', async () => {
    const fake = fakeStore([
      deal({ id: 'later', label: 'Spring', endsAt: NOW + 3 * HOUR }),
      deal({ id: 'full', label: 'Launch week', tokens: 80, maxGrants: 1 }),
      deal({ id: 'code', kind: 'code', code: 'LAUNCH', label: 'Code', endsAt: NOW + 1 }),
    ])
    const service = createPromotionService(fake.store, ledgerId)
    await service.redeemPromotionCode('u1', 'LAUNCH')
    await service.grantSignupPromotions('u1')

    await expect(service.getGrantedSignupDeal('u1')).resolves.toEqual({
      label: 'Launch week',
      tokens: 80,
    })
  })

  it('is null for an account that holds no grant while a deal is active', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    await service.grantSignupPromotions('ada')
    fake.deleteAccount('ada')
    await service.grantSignupPromotions('ada#2')

    await expect(service.getActiveSignupDeal()).resolves.not.toBeNull()
    await expect(service.getGrantedSignupDeal('ada#2')).resolves.toBeNull()
  })

  it('never throws: a failing read is reported and shows no deal', async () => {
    const fake = fakeStore([deal()])
    const service = createPromotionService(fake.store, ledgerId)
    fake.failOnce('grantedSignupDeal')

    await expect(service.getGrantedSignupDeal('u1')).resolves.toBeNull()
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
    expect(typeof mod.getGrantedSignupDeal).toBe('function')
  })
})
