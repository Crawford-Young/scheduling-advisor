import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeLoading from './loading'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      exit,
    }: {
      readonly children: React.ReactNode
      readonly exit?: string
    }) => (
      <div data-testid="view-transition" data-exit={exit}>
        {children}
      </div>
    ),
  }
})

describe('MeLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<MeLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('matches the page: a form-width column with the avatar, two sharing rows, the gear sections and six rows', () => {
    const { container } = render(<MeLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
    // The profile card's 48px avatar, a circle.
    expect(busy?.querySelectorAll('.size-12.rounded-full')).toHaveLength(1)
    // "What friends see": two rows, each a 44px Select with 8px above and below.
    expect(busy?.querySelectorAll('.h-15')).toHaveLength(2)
    // Daily check-in, Goals, Settings, Integrations, Tokens and Sign out: 48px rows.
    expect(busy?.querySelectorAll('.h-12')).toHaveLength(6)
  })

  it('holds the place of My gear between the sharing rows and the account rows', () => {
    const { container } = render(<MeLoading />)
    const gear = container.querySelector('[data-skeleton="gear"]')
    expect(gear).not.toBeNull()
    // Two sections (an activity and Other; the real count is not known while loading), each
    // a heading over a row of 44px pill chips and its own "Add to" form: a 44px field and button.
    const sections = gear?.querySelectorAll('[data-skeleton="gear-section"]')
    expect(sections).toHaveLength(2)
    for (const section of sections ?? []) {
      expect(section.querySelectorAll('.h-5')).toHaveLength(1)
      expect(section.querySelectorAll('.h-11.rounded-full')).toHaveLength(2)
      expect(section.querySelectorAll('.h-11.rounded-md')).toHaveLength(2)
    }
    // No form outside the sections: the old single add bar is gone.
    expect(gear?.querySelectorAll('.h-11.rounded-md')).toHaveLength(4)
    const sharing = container.querySelector('.h-15')
    const account = container.querySelector('.h-12')
    expect(sharing?.compareDocumentPosition(gear as Element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(gear?.compareDocumentPosition(account as Element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })
})

describe('MeLoading profile card', () => {
  it('draws the avatar and the friend counts inside one card, the rest flat', () => {
    const { container } = render(<MeLoading />)
    const card = container
      .querySelector('.size-12.rounded-full')!
      .closest('.bg-card.border-border.rounded-xl.border')
    expect(card).not.toBeNull()
    expect(card).toHaveClass('p-4', 'sm:p-6')
    expect(card!.querySelector('.h-11')).not.toBeNull()
    expect(card!.querySelector('.h-15, .h-12, [data-skeleton="gear"]')).toBeNull()
  })

  it('draws every placeholder in the card a step lighter than the card, so it shows', () => {
    const { container } = render(<MeLoading />)
    const card = container.querySelector('.size-12.rounded-full')!.closest('.bg-card')!
    const placeholders = card.querySelectorAll('.rounded-md, .rounded-full')
    expect(placeholders).toHaveLength(5)
    for (const placeholder of placeholders) {
      expect(placeholder).toHaveClass('bg-surface-raised')
      expect(placeholder).not.toHaveClass('bg-surface')
    }
  })
})
