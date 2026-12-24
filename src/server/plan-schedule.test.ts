// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import { FakeApiError, FakeStripe, itemsOn, type FakeItems } from '../../tests/mocks/fake-stripe'

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))
vi.mock('@/db', () => ({ db: {} }))
const reportErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError: reportErrorMock }))

import { planSchedule } from '@/server/plan-schedule'

const NOW = new Date('2026-12-24T12:00:00Z')
const JAN_10 = new Date('2027-01-10T09:00:00Z')
const JAN_23 = new Date('2027-01-23T09:00:00Z')
const MARCH_1 = new Date('2027-03-01T09:00:00Z')
const YESTERDAY = new Date('2026-12-23T12:00:00Z')

let fake: FakeStripe
let customer: string

const seconds = (date: Date): number => date.getTime() / 1000

function periodTo(end: Date): FakeItems {
  const [item] = itemsOn('price_growth').data
  return { data: [{ ...item!, current_period_end: seconds(end) }] }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  fake = new FakeStripe()
  holder.client = fake.client
  customer = fake.addCustomer()
})

afterEach(() => {
  vi.useRealTimers()
  reportErrorMock.mockReset()
})

describe('planSchedule', () => {
  it.each(['active', 'trialing'])('answers the renewal date of an %s one', async (status) => {
    fake.addSubscription(customer, status, { items: periodTo(JAN_23) })
    expect(await planSchedule(customer)).toEqual({ next: 'tokens', on: JAN_23 })
  })

  it('answers the period end of a subscription that does not renew', async () => {
    fake.addSubscription(customer, 'active', {
      items: periodTo(JAN_23),
      cancel_at_period_end: true,
    })
    expect(await planSchedule(customer)).toEqual({ next: 'end', on: JAN_23 })
  })

  it('answers the day a subscription is set to be canceled at', async () => {
    fake.addSubscription(customer, 'active', {
      items: periodTo(JAN_23),
      cancel_at: seconds(MARCH_1),
    })
    expect(await planSchedule(customer)).toEqual({ next: 'end', on: MARCH_1 })
  })

  it('answers the first renewal while any subscription renews', async () => {
    fake.addSubscription(customer, 'active', { items: periodTo(JAN_23) })
    fake.addSubscription(customer, 'active', {
      items: periodTo(JAN_10),
      cancel_at_period_end: true,
    })
    fake.addSubscription(customer, 'active', { items: periodTo(MARCH_1) })
    expect(await planSchedule(customer)).toEqual({ next: 'tokens', on: JAN_23 })
  })

  it('answers the last end when every subscription ends', async () => {
    fake.addSubscription(customer, 'active', {
      items: periodTo(JAN_23),
      cancel_at_period_end: true,
    })
    fake.addSubscription(customer, 'active', {
      items: periodTo(JAN_10),
      cancel_at_period_end: true,
    })
    expect(await planSchedule(customer)).toEqual({ next: 'end', on: JAN_23 })
  })

  it.each(['canceled', 'past_due', 'unpaid', 'paused', 'incomplete'])(
    'answers nothing for a %s one',
    async (status) => {
      fake.addSubscription(customer, status, { items: periodTo(JAN_23) })
      expect(await planSchedule(customer)).toBeNull()
    },
  )

  it('answers no date that has passed, or that Stripe does not give', async () => {
    fake.addSubscription(customer, 'active', { items: periodTo(YESTERDAY) })
    fake.addSubscription(customer, 'active', { items: { data: [] } })
    expect(await planSchedule(customer)).toBeNull()
  })

  it("asks only for this customer's subscriptions", async () => {
    fake.addSubscription(fake.addCustomer(), 'active', { items: periodTo(JAN_23) })
    expect(await planSchedule(customer)).toBeNull()
    expect(fake.calls.map(({ method, path, params }) => [method, path, params.customer])).toEqual([
      ['GET', 'subscriptions', customer],
    ])
  })

  it('reports a Stripe error and answers nothing', async () => {
    fake.before = () => {
      throw new FakeApiError(500, { type: 'api_error', message: 'try later' })
    }
    expect(await planSchedule(customer)).toBeNull()
    expect(reportErrorMock).toHaveBeenCalledOnce()
  })

  it('answers nothing once Stripe has taken three seconds', async () => {
    fake.addSubscription(customer, 'active', { items: periodTo(JAN_23) })
    fake.before = () => new Promise(() => undefined)
    const settled = vi.fn()
    const answer = planSchedule(customer).then(settled)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await answer
    expect(settled).toHaveBeenCalledExactlyOnceWith(null)
  })
})
