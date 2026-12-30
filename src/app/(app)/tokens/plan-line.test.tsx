import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToReadableStream } from 'react-dom/server.browser'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const planScheduleMock = vi.hoisted(() => vi.fn())
const latePaymentMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/plan-schedule', () => ({
  planSchedule: planScheduleMock,
  latePayment: latePaymentMock,
}))

import {
  LatePaymentLine,
  LatePaymentNote,
  PlanDates,
  PlanLine,
  RenewingSwitchNote,
  SwitchNote,
} from './plan-line'

const JAN_23 = new Date('2027-01-23T02:00:00Z')
const EITHER_WAY = 'Your Growth plan adds tokens each time it renews.'

const props = { planName: 'Growth', customerId: 'cus_1', timeZone: 'UTC' } as const

beforeEach(() => {
  planScheduleMock.mockReset()
  latePaymentMock.mockReset()
})

describe('PlanDates', () => {
  it('says when the next tokens arrive', async () => {
    planScheduleMock.mockResolvedValue({ next: 'tokens', on: JAN_23 })
    const { container } = render(await PlanDates(props))
    expect(container).toHaveTextContent(/^Next tokens arrive on January 23\.$/)
    expect(planScheduleMock).toHaveBeenCalledExactlyOnceWith('cus_1')
  })

  it('says when a plan set to end ends, and that tokens stay', async () => {
    planScheduleMock.mockResolvedValue({ next: 'end', on: JAN_23 })
    const { container } = render(await PlanDates(props))
    expect(container).toHaveTextContent(
      /^Your Growth plan ends on January 23\. Tokens you have stay\.$/,
    )
  })

  it("names the day in the viewer's own zone", async () => {
    planScheduleMock.mockResolvedValue({ next: 'tokens', on: JAN_23 })
    render(await PlanDates({ ...props, timeZone: 'America/New_York' }))
    expect(screen.getByText('Next tokens arrive on January 22.')).toBeInTheDocument()
  })

  it('says what holds either way when there is no date', async () => {
    planScheduleMock.mockResolvedValue(null)
    const { container } = render(await PlanDates(props))
    expect(container.textContent).toBe(EITHER_WAY)
  })
})

describe('PlanLine', () => {
  it('asks Stripe nothing for a person without a customer', () => {
    render(<PlanLine {...props} customerId={null} />)
    expect(screen.getByText(EITHER_WAY)).toBeInTheDocument()
    expect(planScheduleMock).not.toHaveBeenCalled()
  })

  // A date in the wrong zone can be a day off.
  it("names no day while the viewer's zone is not known", () => {
    render(<PlanLine {...props} timeZone={null} />)
    expect(screen.getByText(EITHER_WAY)).toBeInTheDocument()
    expect(planScheduleMock).not.toHaveBeenCalled()
  })

  it('sends the page before Stripe answers, then the date', async () => {
    let answer!: (schedule: unknown) => void
    planScheduleMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const stream = await renderToReadableStream(
      <main>
        <PlanLine {...props} />
      </main>,
    )
    const reader = stream.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain(EITHER_WAY)
    expect(first).not.toContain('January')

    answer({ next: 'tokens', on: JAN_23 })
    const later = new TextDecoder().decode((await reader.read()).value)
    expect(later).toContain('Next tokens arrive on January 23.')
  })
})

describe('SwitchNote', () => {
  const NOTE = "If you switch plans, the new plan's tokens arrive with your next renewal."

  it('says when the tokens of a new plan arrive on a plan that renews', async () => {
    planScheduleMock.mockResolvedValue({ next: 'tokens', on: JAN_23 })
    const { container } = render(await RenewingSwitchNote({ customerId: 'cus_1' }))
    expect(container.textContent).toBe(NOTE)
    expect(planScheduleMock).toHaveBeenCalledExactlyOnceWith('cus_1')
  })

  it.each([
    ['is set to end', { next: 'end', on: JAN_23 }],
    ['Stripe says nothing about', null],
  ])('says nothing on a plan that %s', async (_case, schedule) => {
    planScheduleMock.mockResolvedValue(schedule)
    const { container } = render(await RenewingSwitchNote({ customerId: 'cus_1' }))
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps an unseen place for the note until Stripe answers', async () => {
    let answer!: (schedule: unknown) => void
    planScheduleMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const stream = await renderToReadableStream(
      <main>
        <SwitchNote customerId="cus_1" />
      </main>,
    )
    const reader = stream.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain('<div aria-hidden="true" class="invisible">')

    answer({ next: 'tokens', on: JAN_23 })
    const later = new TextDecoder().decode((await reader.read()).value)
    expect(later).toContain('If you switch plans')
    expect(later).not.toContain('invisible')
  })
})

describe('LatePaymentLine', () => {
  const late = {
    customerId: 'cus_1',
    hasPlan: false,
    plans: [
      { name: 'Starter', priceId: 'price_starter' },
      { name: 'Pro', priceId: 'price_pro' },
    ],
  } as const

  it('names the plan of the late payment, what to do, and opens billing', async () => {
    latePaymentMock.mockResolvedValue({ priceId: 'price_pro' })
    const { container } = render(await LatePaymentNote(late))
    expect(
      screen.getByText(
        "The last payment for Pro didn't go through. To get Pro back, pay it or update your card in billing.",
      ),
    ).toBeInTheDocument()
    expect(latePaymentMock).toHaveBeenCalledExactlyOnceWith('cus_1')
    expect(await axe(container)).toHaveNoViolations()

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    await userEvent.click(screen.getByRole('button', { name: 'Open billing' }))
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/stripe/portal', { method: 'POST' })
    fetchMock.mockRestore()
  })

  it.each(['price_old', undefined])('says "your plan" for the price %j', async (priceId) => {
    latePaymentMock.mockResolvedValue({ priceId })
    render(await LatePaymentNote(late))
    expect(
      screen.getByText(
        "The last payment for your plan didn't go through. To get your plan back, pay it or update your card in billing.",
      ),
    ).toBeInTheDocument()
  })

  it('never says a plan is gone to a person who has one', async () => {
    latePaymentMock.mockResolvedValue({ priceId: 'price_pro' })
    const { container } = render(await LatePaymentNote({ ...late, hasPlan: true }))
    expect(
      screen.getByText(
        "The last payment for Pro didn't go through. Pay it or update your card in billing.",
      ),
    ).toBeInTheDocument()
    expect(container).not.toHaveTextContent('back')
  })

  it('shows nothing without a late payment', async () => {
    latePaymentMock.mockResolvedValue(null)
    const { container } = render(await LatePaymentNote(late))
    expect(container).toBeEmptyDOMElement()
  })

  it('sends the page before Stripe answers, then the line', async () => {
    let answer!: (payment: unknown) => void
    latePaymentMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const stream = await renderToReadableStream(
      <main>
        <LatePaymentLine {...late} />
      </main>,
    )
    const reader = stream.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain('</main>')
    expect(first).not.toContain('last payment')

    answer({ priceId: 'price_pro' })
    const later = new TextDecoder().decode((await reader.read()).value)
    expect(later).toContain('The last payment for Pro')
  })
})
