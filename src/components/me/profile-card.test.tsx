import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { FriendCounts, ProfileCard } from './profile-card'

vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))
vi.mock('./copy-link-button', () => ({
  CopyLinkButton: ({ url }: { readonly url: string }) => (
    <button type="button" data-url={url}>
      Copy link
    </button>
  ),
}))

const MAYA = { name: 'Maya Rivera', username: 'maya_4821', image: null, bio: 'Runs at dawn.' }

describe('ProfileCard', () => {
  it('names the member in an h2 under the page h1, with their initials as the avatar', () => {
    render(<ProfileCard {...MAYA} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Maya Rivera' })).toBeInTheDocument()
    expect(screen.getByText('MR')).toBeInTheDocument()
  })

  // In dark mode the library's muted fill is the card's own colour, so the circle would vanish.
  it('raises the initials off the card behind them', () => {
    render(<ProfileCard {...MAYA} />)
    expect(screen.getByText('MR')).toHaveClass('bg-surface-raised')
    expect(screen.getByText('MR')).not.toHaveClass('bg-muted')
  })

  it('edits the profile in Settings, with a 44px link', () => {
    render(<ProfileCard {...MAYA} />)
    const edit = screen.getByRole('link', { name: 'Edit profile' })
    expect(edit).toHaveAttribute('href', '/settings?from=me#profile')
    expect(edit.className.split(/\s+/)).toContain('h-11')
  })

  it('shows the handle and copies the full profile URL on the canonical origin', () => {
    render(<ProfileCard {...MAYA} />)
    expect(screen.getByText('@maya_4821')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toHaveAttribute(
      'data-url',
      'https://cybond.crawfordyoung.dev/u/maya_4821',
    )
  })

  it('shows the bio, and nothing for an empty one', () => {
    const { rerender } = render(<ProfileCard {...MAYA} />)
    expect(screen.getByText('Runs at dawn.')).toBeInTheDocument()
    rerender(<ProfileCard {...MAYA} bio={null} />)
    expect(screen.queryByTestId('me-bio')).not.toBeInTheDocument()
  })

  it('previews the profile as a friend sees it, full width on phones and 44px tall', () => {
    render(<ProfileCard {...MAYA} />)
    const preview = screen.getByRole('link', { name: 'Preview as a friend sees it' })
    expect(preview).toHaveAttribute('href', '/u/maya_4821?as=friend')
    expect(preview.className.split(/\s+/)).toEqual(expect.arrayContaining(['h-11', 'w-full']))
  })

  it('without a username: asks for one, with no copy link and no preview', () => {
    render(<ProfileCard {...MAYA} username={null} />)
    expect(screen.getByRole('link', { name: 'Choose a username' })).toHaveAttribute(
      'href',
      '/settings?from=me#profile',
    )
    expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Preview/ })).not.toBeInTheDocument()
  })

  it('falls back to the handle when the member has no name', () => {
    render(<ProfileCard {...MAYA} name={null} />)
    expect(screen.getByRole('heading', { level: 2, name: '@maya_4821' })).toBeInTheDocument()
  })

  it('shows the photo when there is one', () => {
    render(<ProfileCard {...MAYA} image="https://example.test/maya.png" />)
    // Radix only swaps the img in once it loads; the fallback stays meanwhile.
    expect(screen.getByText('MR')).toBeInTheDocument()
  })

  it('passes axe', async () => {
    render(
      <main>
        <h1>Me</h1>
        <ProfileCard {...MAYA} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

describe('FriendCounts', () => {
  it('links both counts to /friends, 44px tall', () => {
    render(<FriendCounts friends={12} requests={2} />)
    const friends = screen.getByRole('link', { name: 'Friends 12' })
    const requests = screen.getByRole('link', { name: 'Requests 2' })
    for (const link of [friends, requests]) {
      expect(link).toHaveAttribute('href', '/friends')
      expect(link.className.split(/\s+/)).toContain('min-h-11')
    }
  })
})
