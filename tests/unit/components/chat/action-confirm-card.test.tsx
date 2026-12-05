import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { axe } from 'jest-axe'
import { ActionConfirmCard } from '@/components/chat/action-confirm-card'
import { HIT_AREA_CLASS } from '@/lib/hit-area'

describe('ActionConfirmCard', () => {
  const baseProps = {
    action: "Mark 'Morning Run' complete",
    entityType: 'habit' as const,
    date: 'June 1st',
    time: '7:00 AM',
    onConfirm: vi.fn(),
    onDeny: vi.fn(),
  }

  it('renders action text', () => {
    render(<ActionConfirmCard {...baseProps} />)
    expect(screen.getByText("Mark 'Morning Run' complete")).toBeInTheDocument()
  })

  it('renders date and time', () => {
    render(<ActionConfirmCard {...baseProps} />)
    expect(screen.getByText(/June 1st/)).toBeInTheDocument()
    expect(screen.getByText(/7:00 AM/)).toBeInTheDocument()
  })

  it('renders entity type badge', () => {
    render(<ActionConfirmCard {...baseProps} />)
    expect(screen.getByText('habit')).toBeInTheDocument()
  })

  it('calls onConfirm when checkmark clicked', () => {
    const onConfirm = vi.fn()
    render(<ActionConfirmCard {...baseProps} onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('reveals reason input when X clicked', () => {
    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(screen.getByPlaceholderText(/why not/i)).toBeInTheDocument()
  })

  it('cancel hides reason input', () => {
    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.queryByPlaceholderText(/why not/i)).not.toBeInTheDocument()
  })

  it('calls onDeny with reason when Send clicked', () => {
    const onDeny = vi.fn()
    render(<ActionConfirmCard {...baseProps} onDeny={onDeny} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.change(screen.getByPlaceholderText(/why not/i), {
      target: { value: 'wrong date' },
    })
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(onDeny).toHaveBeenCalledWith('wrong date')
  })

  it('calls onDeny with empty string when Send clicked without reason', () => {
    const onDeny = vi.fn()
    render(<ActionConfirmCard {...baseProps} onDeny={onDeny} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(onDeny).toHaveBeenCalledWith('')
  })

  it('shows confirmed state after confirm', () => {
    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(screen.getByText(/confirmed/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /confirm/i })).not.toBeInTheDocument()
  })

  it('shows denied state after deny + send', () => {
    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(screen.getByText(/declined/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /deny/i })).not.toBeInTheDocument()
  })

  it('renders without time for goal entity type', () => {
    render(
      <ActionConfirmCard
        action="Create goal 'Write book'"
        entityType="goal"
        date="December 31st"
        onConfirm={vi.fn()}
        onDeny={vi.fn()}
      />,
    )
    expect(screen.getByText('December 31st')).toBeInTheDocument()
    expect(screen.queryByText(/7:00 AM/)).not.toBeInTheDocument()
  })

  it('renders without date or time (no dateTime block shown)', () => {
    render(
      <ActionConfirmCard
        action="Create event"
        entityType="event"
        onConfirm={vi.fn()}
        onDeny={vi.fn()}
      />,
    )
    expect(screen.getByText('Create event')).toBeInTheDocument()
    expect(screen.queryByText('event')).not.toBeInTheDocument()
  })

  it('renders a defined badge class for the activity entity type, no literal "undefined" token (A9 hardening)', () => {
    render(
      <ActionConfirmCard
        action="Create activity 'Morning Run'"
        entityType="activity"
        date="June 1st"
        onConfirm={vi.fn()}
        onDeny={vi.fn()}
      />,
    )
    const badge = screen.getByText('activity')
    expect(badge.className).not.toMatch(/\bundefined\b/)
    expect(badge.className.length).toBeGreaterThan(0)
  })

  // Legacy cards can stack in one thread: each icon button names its action.
  it('names Confirm and Deny for the action', () => {
    render(<ActionConfirmCard {...baseProps} />)
    expect(
      screen.getByRole('button', { name: "Confirm: Mark 'Morning Run' complete" }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: "Deny: Mark 'Morning Run' complete" }),
    ).toBeInTheDocument()
  })

  it('gives Confirm and Deny a 40px hit area on their 32px circles, 8px apart', () => {
    render(<ActionConfirmCard {...baseProps} />)
    const confirm = screen.getByRole('button', { name: /^confirm/i })
    const deny = screen.getByRole('button', { name: /^deny/i })
    expect(confirm).toHaveClass('h-8', 'w-8', ...HIT_AREA_CLASS.split(' '))
    expect(deny).toHaveClass('h-8', 'w-8', ...HIT_AREA_CLASS.split(' '))
    expect(confirm.parentElement).toHaveClass('gap-2')
  })

  it.each(['habit', 'goal', 'event', 'activity'] as const)(
    'shows the %s type as a neutral span badge inside its text line',
    (entityType) => {
      render(<ActionConfirmCard {...baseProps} entityType={entityType} />)
      const badge = screen.getByText(entityType)
      // A span: the badge sits inside a <p>, where a div is invalid markup.
      expect(badge.tagName).toBe('SPAN')
      expect(badge).toHaveClass('bg-secondary', 'text-secondary-foreground')
    },
  )

  it('marks a confirmed action in the accent-subtle tone and a declined one in the destructive text tone', () => {
    const { unmount } = render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
    expect(screen.getByText('Confirmed')).toHaveClass(
      'bg-accent-subtle',
      'text-accent-subtle-foreground',
    )
    unmount()

    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /^deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(screen.getByText('Declined')).toHaveClass('text-destructive-text')
  })

  it('has no axe violations while pending and once confirmed', async () => {
    render(
      <main>
        <ActionConfirmCard {...baseProps} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
    fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('renders detail when provided', () => {
    render(
      <ActionConfirmCard
        action="Create event"
        entityType="event"
        date="June 1st"
        detail="Retroactive — originally June 1st"
        onConfirm={vi.fn()}
        onDeny={vi.fn()}
      />,
    )
    expect(screen.getByText('Retroactive — originally June 1st')).toBeInTheDocument()
  })
})
