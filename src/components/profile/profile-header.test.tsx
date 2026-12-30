import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ProfileIdentity } from '@/server/queries/profile'
import { ProfileHeader } from './profile-header'

vi.mock('@/lib/ui', () => ({
  Avatar: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="avatar">{children}</span>
  ),
  AvatarImage: ({ src, alt }: { src?: string; alt?: string }) => (
    <img data-testid="avatar-image" src={src} alt={alt} />
  ),
  AvatarFallback: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="avatar-fallback">{children}</span>
  ),
}))

function makeIdentity(overrides: Partial<ProfileIdentity> = {}): ProfileIdentity {
  return {
    id: 'user-1',
    name: 'Ada Lovelace',
    username: 'ada',
    image: null,
    bio: null,
    createdAt: new Date('2026-01-15T00:00:00.000Z'),
    isOwner: false,
    ...overrides,
  }
}

describe('ProfileHeader', () => {
  // happy-dom does no layout: these pin the classes; the 375/1280 px e2e
  // (profile-layout.spec.ts) measures the real boxes.
  describe('layout', () => {
    it('puts the avatar beside the name and @username, centred on that pair', () => {
      render(<ProfileHeader identity={makeIdentity({ bio: 'I write algorithms.' })} />)

      const row = screen.getByTestId('avatar').parentElement as HTMLElement
      expect(row).toHaveClass('flex', 'items-center', 'gap-4')
      expect(row).toContainElement(screen.getByRole('heading', { name: 'Ada Lovelace' }))
      expect(row).toContainElement(screen.getByText('@ada'))
    })

    it('runs the bio and member-since lines under the avatar, not in a column beside it', () => {
      render(<ProfileHeader identity={makeIdentity({ bio: 'I write algorithms.' })} />)

      const row = screen.getByTestId('avatar').parentElement as HTMLElement
      expect(row).not.toContainElement(screen.getByTestId('profile-bio'))
      expect(row).not.toContainElement(screen.getByText('Member since January 2026'))
    })

    it('spaces the identity row, bio and member-since 12px apart', () => {
      render(<ProfileHeader identity={makeIdentity({ bio: 'I write algorithms.' })} />)

      const stack = screen.getByTestId('profile-bio').parentElement as HTMLElement
      expect(stack).toHaveClass('space-y-3')
      expect(stack).toContainElement(screen.getByTestId('avatar'))
    })

    it('lets a long unbroken name wrap inside the row instead of widening the page', () => {
      render(<ProfileHeader identity={makeIdentity({ name: 'A'.repeat(80) })} />)

      const heading = screen.getByRole('heading', { level: 1 })
      expect(heading).toHaveClass('wrap-anywhere')
      expect(heading.parentElement).toHaveClass('min-w-0')
    })

    it('stacks the action under the identity on phones and beside it from sm', () => {
      render(
        <ProfileHeader identity={makeIdentity()} action={<button type="button">Add</button>} />,
      )

      const header = screen.getByRole('button', { name: 'Add' }).parentElement as HTMLElement
      expect(header).toContainElement(screen.getByRole('heading', { name: 'Ada Lovelace' }))
      expect(header).toHaveClass(
        'flex',
        'flex-col',
        'gap-4',
        'sm:flex-row',
        'sm:items-start',
        'sm:justify-between',
      )
    })
  })

  it('renders initials from the first two words of the name, uppercased', () => {
    render(<ProfileHeader identity={makeIdentity({ name: 'Ada Lovelace' })} />)

    expect(screen.getByTestId('avatar-fallback')).toHaveTextContent('AL')
  })

  it('falls back to the first two characters of the username, uppercased, when name is null', () => {
    render(<ProfileHeader identity={makeIdentity({ name: null, username: 'carol' })} />)

    expect(screen.getByTestId('avatar-fallback')).toHaveTextContent('CA')
  })

  it('renders the display name and @username when name is present', () => {
    render(<ProfileHeader identity={makeIdentity({ name: 'Ada Lovelace', username: 'ada' })} />)

    expect(screen.getByRole('heading', { name: 'Ada Lovelace' })).toBeInTheDocument()
    expect(screen.getByText('@ada')).toBeInTheDocument()
  })

  it('falls back the display name to @username when name is null', () => {
    render(<ProfileHeader identity={makeIdentity({ name: null, username: 'carol' })} />)

    expect(screen.getByRole('heading', { name: '@carol' })).toBeInTheDocument()
  })

  it('does not render bio text when bio is null', () => {
    render(<ProfileHeader identity={makeIdentity({ bio: null })} />)

    expect(screen.queryByTestId('profile-bio')).not.toBeInTheDocument()
  })

  it('renders bio text when bio is present', () => {
    render(<ProfileHeader identity={makeIdentity({ bio: 'I write algorithms.' })} />)

    expect(screen.getByText('I write algorithms.')).toBeInTheDocument()
  })

  it('renders member-since text with month and year', () => {
    render(
      <ProfileHeader
        identity={makeIdentity({ createdAt: new Date('2026-03-10T00:00:00.000Z') })}
      />,
    )

    expect(screen.getByText('Member since March 2026')).toBeInTheDocument()
  })

  it('does not render an avatar image when image is null', () => {
    render(<ProfileHeader identity={makeIdentity({ image: null })} />)

    expect(screen.queryByTestId('avatar-image')).not.toBeInTheDocument()
  })

  it('renders an avatar image with the given src when image is present', () => {
    render(<ProfileHeader identity={makeIdentity({ image: 'https://example.com/ada.png' })} />)

    expect(screen.getByTestId('avatar-image')).toHaveAttribute('src', 'https://example.com/ada.png')
  })

  it('renders the identity alone, with no action wrapper, when no action is provided', () => {
    const { container } = render(<ProfileHeader identity={makeIdentity()} />)

    expect(container.querySelector('.justify-between')).toBeNull()
    expect(container.firstElementChild).toHaveClass('space-y-3')
  })

  it('renders the action node when provided', () => {
    render(
      <ProfileHeader
        identity={makeIdentity()}
        action={<div data-testid="header-action">Add friend</div>}
      />,
    )

    expect(screen.getByTestId('header-action')).toBeInTheDocument()
  })
})

describe('ProfileHeader: one long unbroken word', () => {
  it('may break the bio and username anywhere, beside an action too', () => {
    const word = 'w'.repeat(160)
    render(
      <ProfileHeader
        identity={makeIdentity({ bio: word })}
        action={<button type="button">Add friend</button>}
      />,
    )
    expect(screen.getByTestId('profile-bio')).toHaveClass('wrap-anywhere')
    expect(screen.getByText('@ada')).toHaveClass('wrap-anywhere')
    expect(screen.getByTestId('profile-bio').parentElement).toHaveClass('min-w-0')
  })
})

describe('ProfileHeader initials', () => {
  it('keeps the first grapheme of each word whole', () => {
    render(<ProfileHeader identity={makeIdentity({ name: '🇳🇿 e\u0301mile' })} />)
    expect(screen.getByTestId('avatar-fallback').textContent).toBe('🇳🇿E\u0301')
  })
})
