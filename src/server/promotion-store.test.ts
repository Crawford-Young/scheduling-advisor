import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every builder call returns the same chain; awaiting it resolves the next
// queued result. These tests pin how each method reads its rows.
const mock = vi.hoisted(() => {
  const results: unknown[][] = []
  const calls: string[] = []
  const chain: Record<string, unknown> = {}
  const handler: ProxyHandler<object> = {
    get(_t, prop: string) {
      if (prop === 'then') {
        const value = results.shift() ?? []
        return (resolve: (v: unknown) => void) => resolve(value)
      }
      return (...args: unknown[]) => {
        calls.push(prop)
        const arg = args[0]
        if (typeof arg === 'function') (arg as (qb: unknown) => unknown)(proxy)
        return proxy
      }
    },
  }
  const proxy = new Proxy(chain, handler)
  return { results, calls, proxy }
})

vi.mock('@/db', () => ({ db: mock.proxy }))

import { dbPromotionStore as store } from '@/server/promotion-store'

beforeEach(() => {
  mock.results.length = 0
  mock.calls.length = 0
})

// What each statement does is proved on Postgres, in
// tests/integration/deal-limit.pg.test.ts.
describe('dbPromotionStore', () => {
  it('claim inserts through a conditional select and reports whether a row came back', async () => {
    mock.results.push([{ ledgerEntryId: 'l1' }], [])
    await expect(store.claim('u1', 'p1', 'l1', 'hash')).resolves.toBe(true)
    await expect(store.claim('u1', 'p1', 'l2', 'hash')).resolves.toBe(false)
    expect(mock.calls).toEqual(
      expect.arrayContaining(['insert', 'onConflictDoNothing', 'returning']),
    )
  })

  it('withinCap is true only for a row that says ok', async () => {
    mock.results.push([{ ok: true }], [{ ok: false }], [])
    await expect(store.withinCap('p1')).resolves.toBe(true)
    await expect(store.withinCap('p1')).resolves.toBe(false)
    await expect(store.withinCap('missing')).resolves.toBe(false)
  })

  it('release deletes and credit inserts without reading rows', async () => {
    await expect(store.release('u1', 'p1')).resolves.toBeUndefined()
    await expect(store.credit('u1', 'p1')).resolves.toBeUndefined()
    expect(mock.calls).toEqual(expect.arrayContaining(['delete', 'insert', 'onConflictDoNothing']))
  })

  it('grantState maps the joined ledger id', async () => {
    mock.results.push([], [{ creditId: null }], [{ creditId: 'l1' }])
    await expect(store.grantState('u1', 'p1')).resolves.toBeNull()
    await expect(store.grantState('u1', 'p1')).resolves.toBe('uncredited')
    await expect(store.grantState('u1', 'p1')).resolves.toBe('credited')
  })

  it('lists uncredited and active signup promotions by id', async () => {
    mock.results.push([{ promotionId: 'p1' }], [{ id: 'p2' }, { id: 'p3' }])
    await expect(store.uncreditedPromotionIds('u1')).resolves.toEqual(['p1'])
    await expect(store.activeSignupPromotionIds()).resolves.toEqual(['p2', 'p3'])
  })

  it('reads the active signup deal as its label and tokens, or null', async () => {
    mock.results.push([{ label: 'Launch week', tokens: 50 }], [])
    await expect(store.activeSignupDeal()).resolves.toEqual({ label: 'Launch week', tokens: 50 })
    await expect(store.activeSignupDeal()).resolves.toBeNull()
    expect(mock.calls).toEqual(expect.arrayContaining(['orderBy', 'limit']))
  })

  it('reads the granted signup deal as its label and tokens, or null', async () => {
    mock.results.push([{ label: 'Launch week', tokens: 50 }], [])
    await expect(store.grantedSignupDeal('u1')).resolves.toEqual({
      label: 'Launch week',
      tokens: 50,
    })
    await expect(store.grantedSignupDeal('u1')).resolves.toBeNull()
  })

  it('reads the sign-in email, and rejects when there is no such account', async () => {
    mock.results.push([{ email: 'ada@example.com' }], [])
    await expect(store.signInEmail('u1')).resolves.toBe('ada@example.com')
    await expect(store.signInEmail('u1')).rejects.toThrow('no account')
  })

  it('finds a code promotion, or null', async () => {
    mock.results.push([{ id: 'p1' }], [])
    await expect(store.findCodePromotionId('LAUNCH')).resolves.toBe('p1')
    await expect(store.findCodePromotionId('nope')).resolves.toBeNull()
  })
})
