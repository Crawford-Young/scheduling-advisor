import { describe, it, expect, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import {
  ActionConfirmCard,
  type ActionCardBulk,
  type ActionConfirmOutcome,
} from '@/components/chat/action-confirm-card'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'

describe('ActionConfirmCard', () => {
  const baseProps = {
    action: "Mark 'Morning Run' complete",
    entityType: 'habit' as const,
    date: 'June 1st',
    time: '7:00 AM',
    onConfirm: vi.fn(async (): Promise<ActionConfirmOutcome> => 'done'),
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
    const onConfirm = vi.fn(async (): Promise<ActionConfirmOutcome> => 'done')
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

  it('shows confirmed state after confirm', async () => {
    render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByText(/confirmed/i)).toBeInTheDocument()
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

  it('gives Confirm and Deny a 44px hit area on their 32px circles, 12px apart', () => {
    render(<ActionConfirmCard {...baseProps} />)
    const confirm = screen.getByRole('button', { name: /^confirm/i })
    const deny = screen.getByRole('button', { name: /^deny/i })
    expect(confirm).toHaveClass('h-8', 'w-8', ...HIT_AREA_44_CLASS.split(' '))
    expect(deny).toHaveClass('h-8', 'w-8', ...HIT_AREA_44_CLASS.split(' '))
    expect(confirm.parentElement).toHaveClass('gap-3')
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

  it('marks a confirmed action in the accent-subtle tone and a declined one in the destructive text tone', async () => {
    const { unmount } = render(<ActionConfirmCard {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
    expect(await screen.findByText('Confirmed')).toHaveClass(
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
    await screen.findByText('Confirmed')
    expect(await axe(document.body)).toHaveNoViolations()
  })

  // cybond-specs#52: the card makes the change itself, so the confirm is a
  // request that can be refused (fixed, changed since, gone) or fail.
  describe('when the confirm is a write', () => {
    function deferred(): {
      readonly promise: Promise<ActionConfirmOutcome>
      readonly resolve: (outcome: ActionConfirmOutcome) => void
    } {
      let resolve: (outcome: ActionConfirmOutcome) => void = () => undefined
      const promise = new Promise<ActionConfirmOutcome>((done) => {
        resolve = done
      })
      return { promise, resolve }
    }

    it('disables Confirm and Deny while the write is in flight', async () => {
      const pending = deferred()
      render(<ActionConfirmCard {...baseProps} onConfirm={() => pending.promise} />)
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      expect(screen.getByRole('button', { name: /^confirm/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /^deny/i })).toBeDisabled()
      pending.resolve('done')
      expect(await screen.findByText('Confirmed')).toBeInTheDocument()
    })

    it('cannot be declined from an open reason form while the write is in flight', async () => {
      const pending = deferred()
      const onDeny = vi.fn()
      render(<ActionConfirmCard {...baseProps} onConfirm={() => pending.promise} onDeny={onDeny} />)
      fireEvent.click(screen.getByRole('button', { name: /^deny/i }))
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      pending.resolve('done')
      expect(await screen.findByText('Confirmed')).toBeInTheDocument()
      expect(onDeny).not.toHaveBeenCalled()
    })

    it('stays open with the refusal as a plain alert, and can be tried again', async () => {
      const onConfirm = vi
        .fn<() => Promise<ActionConfirmOutcome>>()
        .mockResolvedValueOnce({ error: 'That event changed. Ask Cy again.' })
        .mockResolvedValueOnce('done')
      render(<ActionConfirmCard {...baseProps} onConfirm={onConfirm} />)
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'That event changed. Ask Cy again.',
      )
      expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
      expect(screen.queryByText('Confirmed')).not.toBeInTheDocument()
      // Still open: Confirm (to try again) and Deny (to tell Cy) are both there.
      expect(screen.getByRole('button', { name: /^deny/i })).toBeEnabled()
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      expect(await screen.findByText('Confirmed')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(onConfirm).toHaveBeenCalledTimes(2)
    })

    it('can still be declined after a refusal', async () => {
      const onDeny = vi.fn()
      render(
        <ActionConfirmCard
          {...baseProps}
          onConfirm={async () => ({ error: 'Nope.' })}
          onDeny={onDeny}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      await screen.findByRole('alert')
      fireEvent.click(screen.getByRole('button', { name: /^deny/i }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /send/i }))
      expect(onDeny).toHaveBeenCalledWith('')
      expect(screen.getByText('Declined')).toBeInTheDocument()
    })

    it('stays pending with no message when the confirm is set aside (signed out)', async () => {
      const onConfirm = vi.fn(async (): Promise<ActionConfirmOutcome> => 'open')
      render(<ActionConfirmCard {...baseProps} onConfirm={onConfirm} />)
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      await waitFor(() => expect(screen.getByRole('button', { name: /^confirm/i })).toBeEnabled())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.queryByText('Confirmed')).not.toBeInTheDocument()
    })

    it('has no axe violations with a refusal showing', async () => {
      render(
        <main>
          <ActionConfirmCard {...baseProps} onConfirm={async () => ({ error: 'Nope.' })} />
        </main>,
      )
      fireEvent.click(screen.getByRole('button', { name: /^confirm/i }))
      await screen.findByRole('alert')
      expect(await axe(document.body)).toHaveNoViolations()
    })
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

// cybond-specs#50: "Confirm all" settles every open card of a message at once.
describe('ActionConfirmCard in a "Confirm all" batch', () => {
  const props = {
    action: 'Delete the book club',
    entityType: 'event' as const,
    date: '2031-05-10',
    onConfirm: vi.fn(async (): Promise<ActionConfirmOutcome> => 'done'),
    onDeny: vi.fn(),
  }

  /** A batch that records who joined, and how to settle the one that is in. */
  function batch(busy = false): {
    readonly bulk: ActionCardBulk
    readonly settle: () => ((outcome: ActionConfirmOutcome) => void) | undefined
    readonly joined: () => number
    readonly left: ReturnType<typeof vi.fn>
  } {
    let current: ((outcome: ActionConfirmOutcome) => void) | undefined
    let count = 0
    const left = vi.fn(() => {
      count -= 1
      current = undefined
    })
    const join = vi.fn((settle: (outcome: ActionConfirmOutcome) => void) => {
      count += 1
      current = settle
      return left
    })
    return { bulk: { join, busy, saving: busy }, settle: () => current, joined: () => count, left }
  }

  it('joins while it is open and unanswered', () => {
    const { bulk, joined } = batch()
    render(<ActionConfirmCard {...props} bulk={bulk} />)
    expect(joined()).toBe(1)
  })

  it('shows Confirmed when the batch made its change, and leaves', () => {
    const { bulk, settle, joined } = batch()
    render(<ActionConfirmCard {...props} bulk={bulk} />)
    act(() => settle()!('done'))
    expect(screen.getByText('Confirmed')).toBeInTheDocument()
    expect(joined()).toBe(0)
  })

  it('stays open with its refusal when the batch refused it, and leaves', () => {
    const { bulk, settle, joined } = batch()
    render(<ActionConfirmCard {...props} bulk={bulk} />)
    act(() => settle()!({ error: 'That event is fixed.' }))
    expect(screen.getByRole('alert')).toHaveTextContent('That event is fixed.')
    expect(screen.getByRole('button', { name: 'Confirm: Delete the book club' })).toBeEnabled()
    expect(joined()).toBe(0)
  })

  it('stays open and in the batch when the batch was set aside', () => {
    const { bulk, settle, joined } = batch()
    render(<ActionConfirmCard {...props} bulk={bulk} />)
    act(() => settle()!('open'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(joined()).toBe(1)
  })

  it('leaves while its own confirm runs and while the person is declining it', async () => {
    let finish: (outcome: ActionConfirmOutcome) => void = () => undefined
    const onConfirm = vi.fn(
      () => new Promise<ActionConfirmOutcome>((resolve) => (finish = resolve)),
    )
    const { bulk, joined } = batch()
    render(<ActionConfirmCard {...props} onConfirm={onConfirm} bulk={bulk} />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm: Delete the book club' }))
    expect(joined()).toBe(0)
    await act(async () => finish('open'))
    expect(joined()).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Deny: Delete the book club' }))
    expect(joined()).toBe(0)
  })

  it('takes no clicks while the batch is running', () => {
    const { bulk } = batch(true)
    render(<ActionConfirmCard {...props} bulk={bulk} />)
    expect(screen.getByRole('button', { name: 'Confirm: Delete the book club' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny: Delete the book club' })).toBeDisabled()
  })
})
