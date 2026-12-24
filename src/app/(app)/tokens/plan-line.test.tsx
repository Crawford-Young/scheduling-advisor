import { render, screen } from '@testing-library/react'
import { renderToReadableStream } from 'react-dom/server.browser'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const planScheduleMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/plan-schedule', () => ({ planSchedule: planScheduleMock }))

import { PlanDates, PlanLine, RenewingSwitchNote, SwitchNote } from './plan-line'

const JAN_23 = new Date('2027-01-23T02:00:00Z')
const EITHER_WAY = 'Your Growth plan adds tokens each time it renews.'

const props = { planName: 'Growth', customerId: 'cus_1', timeZone: 'UTC' } as const

beforeEach(() => {
  planScheduleMock.mockReset()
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
