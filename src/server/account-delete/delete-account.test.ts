// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  endBilling,
  prepareGoogleRevoke,
  revokeAtGoogle,
  deleteAccountRows,
  dealEmailHash,
  reportError,
  clearAccountRedis,
  findUser,
  tokenRows,
  error,
  order,
} = vi.hoisted(() => ({
  endBilling: vi.fn(),
  prepareGoogleRevoke: vi.fn(),
  revokeAtGoogle: vi.fn(),
  deleteAccountRows: vi.fn(),
  dealEmailHash: vi.fn(),
  reportError: vi.fn(),
  clearAccountRedis: vi.fn(),
  findUser: vi.fn(),
  tokenRows: vi.fn(),
  error: vi.fn(),
  order: [] as string[],
}))
vi.mock('@/server/account-delete/billing', () => ({ endBilling }))
vi.mock('@/server/account-delete/google', () => ({ prepareGoogleRevoke }))
vi.mock('@/server/account-delete/rows', () => ({ deleteAccountRows }))
vi.mock('@/server/account-delete/redis', () => ({ clearAccountRedis }))
vi.mock('@/server/deal-email-hash', () => ({ dealEmailHash }))
vi.mock('@/lib/report-error', () => ({ reportError }))
vi.mock('@/lib/logger', () => ({ logger: { error } }))
vi.mock('@/db', () => ({
  db: {
    query: { users: { findFirst: findUser } },
    select: () => ({ from: () => ({ where: tokenRows }) }),
  },
}))

import { deleteAccount } from '@/server/account-delete/delete-account'

const USER = 'user-1'
const ROW = { username: 'ada_1', email: 'ada@example.com', stripeCustomerId: 'cus_1' }

const EMAIL_HASH = 'a'.repeat(64)

const STEPS = ['billing', 'google read', 'rows', 'google revoke', 'redis']

function answer(mock: typeof endBilling, step: string, value: unknown): void {
  mock.mockReset().mockImplementation(() => {
    order.push(step)
    return Promise.resolve(value)
  })
}

beforeEach(() => {
  order.length = 0
  error.mockReset()
  findUser.mockReset().mockResolvedValue(ROW)
  dealEmailHash.mockReset().mockReturnValue(EMAIL_HASH)
  reportError.mockReset()
  tokenRows.mockReset().mockResolvedValue([{ id: 'token-1' }, { id: 'token-2' }])
  answer(endBilling, 'billing', { ok: true, ended: false })
  answer(prepareGoogleRevoke, 'google read', revokeAtGoogle)
  answer(revokeAtGoogle, 'google revoke', undefined)
  answer(deleteAccountRows, 'rows', true)
  answer(clearAccountRedis, 'redis', undefined)
})

describe('deleteAccount', () => {
  it('ends billing, reads the Google tokens, deletes the rows, then revokes and clears Redis', async () => {
    expect(await deleteAccount(USER, ' Ada_1 ')).toEqual({ status: 'deleted' })
    expect(order).toEqual(STEPS)
    expect(endBilling).toHaveBeenCalledWith({
      id: USER,
      email: ROW.email,
      stripeCustomerId: ROW.stripeCustomerId,
    })
    expect(prepareGoogleRevoke).toHaveBeenCalledWith(USER)
    expect(dealEmailHash).toHaveBeenCalledWith(ROW.email)
    expect(deleteAccountRows).toHaveBeenCalledWith(USER, EMAIL_HASH)
    expect(clearAccountRedis).toHaveBeenCalledWith(USER, ['token-1', 'token-2'])
  })

  it('deletes the account all the same when Google leaves something to say', async () => {
    answer(revokeAtGoogle, 'google revoke', 'One more thing to do.')
    expect(await deleteAccount(USER, 'ada_1')).toEqual({
      status: 'deleted',
      notice: 'One more thing to do.',
    })
    expect(order).toEqual(STEPS)
  })

  it('deletes the account all the same, keeping no deal, when its email cannot be hashed', async () => {
    const failure = new Error('no key')
    dealEmailHash.mockImplementation(() => {
      throw failure
    })
    expect(await deleteAccount(USER, 'ada_1')).toEqual({ status: 'deleted' })
    expect(order).toEqual(STEPS)
    expect(deleteAccountRows).toHaveBeenCalledWith(USER, null)
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('checks the typed text against the row before it does anything', async () => {
    expect(await deleteAccount(USER, 'ada_2')).toEqual({ status: 'mismatch' })
    expect(order).toEqual([])
  })

  it('takes the word "delete" from a person without a username', async () => {
    findUser.mockResolvedValue({ ...ROW, username: null })
    expect(await deleteAccount(USER, 'ada_1')).toEqual({ status: 'mismatch' })
    expect(await deleteAccount(USER, 'delete')).toEqual({ status: 'deleted' })
  })

  it('answers deleted for an account that is already gone', async () => {
    findUser.mockResolvedValue(undefined)
    expect(await deleteAccount(USER, 'ada_1')).toEqual({ status: 'deleted' })
    expect(order).toEqual([])
  })

  it('answers deleted when another tab deleted it first', async () => {
    deleteAccountRows.mockResolvedValue(false)
    expect(await deleteAccount(USER, 'ada_1')).toEqual({ status: 'deleted' })
  })

  it.each(['none', 'some', 'unsure'])(
    'deletes nothing when billing failed with %s ended',
    async (ended) => {
      endBilling.mockResolvedValue({ ok: false, ended })
      expect(await deleteAccount(USER, 'ada_1')).toEqual({ status: 'billing_failed', ended })
      expect(prepareGoogleRevoke).not.toHaveBeenCalled()
      expect(deleteAccountRows).not.toHaveBeenCalled()
      expect(clearAccountRedis).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])(
    'says the account is still there when the delete failed (subscription ended: %s)',
    async (ended) => {
      endBilling.mockResolvedValue({ ok: true, ended })
      deleteAccountRows.mockRejectedValue(new TypeError(`DELETE failed for ${ROW.email}`))
      expect(await deleteAccount(USER, 'ada_1')).toEqual({
        status: 'not_deleted',
        subscriptionEnded: ended,
      })
      expect(clearAccountRedis).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledWith(
        { event: 'account_not_deleted', userId: USER, errorName: 'TypeError' },
        expect.any(String),
      )
    },
  )

  it('sends Google nothing when the delete failed, so the calendar stays connected', async () => {
    deleteAccountRows.mockRejectedValue(new Error('DELETE failed'))
    expect(await deleteAccount(USER, 'ada_1')).toEqual({
      status: 'not_deleted',
      subscriptionEnded: false,
    })
    expect(prepareGoogleRevoke).toHaveBeenCalledOnce()
    expect(revokeAtGoogle).not.toHaveBeenCalled()
  })

  it('keeps the account when its Google rows cannot be read', async () => {
    endBilling.mockResolvedValue({ ok: true, ended: true })
    prepareGoogleRevoke.mockRejectedValue(new Error(ROW.email))
    expect(await deleteAccount(USER, 'ada_1')).toEqual({
      status: 'not_deleted',
      subscriptionEnded: true,
    })
    expect(deleteAccountRows).not.toHaveBeenCalled()
  })

  it.each([
    ['the person', findUser],
    ['their access tokens', tokenRows],
  ])('touches nothing when %s cannot be read', async (_, read) => {
    read.mockRejectedValue(new Error(ROW.email))
    expect(await deleteAccount(USER, 'ada_1')).toEqual({
      status: 'not_deleted',
      subscriptionEnded: false,
    })
    expect(order).toEqual([])
    expect(JSON.stringify(error.mock.calls)).not.toContain(ROW.email)
  })
})
