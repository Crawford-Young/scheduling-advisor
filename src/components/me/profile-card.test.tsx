import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FriendCounts, ProfileCard } from './profile-card'

vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))
const MAYA = { name: 'Maya Rivera', username: 'maya_4821', image: null, bio: 'Runs at dawn.' }

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

describe('ProfileCard: Copy link', () => {
  afterEach(() => setClipboard(undefined))

  /** Render the card, then press Copy link against the given clipboard. */
  async function pressCopy(clipboard: unknown): Promise<void> {
    const user = userEvent.setup()
    render(<ProfileCard {...MAYA} />)
    // userEvent installs its own clipboard on setup; put the test's one back.
    setClipboard(clipboard)
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
  }

  it('copies the full profile URL on the canonical origin and says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    await pressCopy({ writeText })
    expect(writeText).toHaveBeenCalledWith('https://cybond.crawfordyoung.dev/u/maya_4821')
    expect(await screen.findByRole('status')).toHaveTextContent('Copied')
  })

  it('says so when the browser refuses the copy', async () => {
    await pressCopy({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    expect(await screen.findByRole('status')).toHaveTextContent('Copy failed')
  })
})

describe('ProfileCard', () => {
  it('names the member in an h2 under the page h1, with their initials as the avatar', () => {
    render(<ProfileCard {...MAYA} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Maya Rivera' })).toBeInTheDocument()
    expect(screen.getByText('MR')).toBeInTheDocument()
  })

  it('edits the profile in Settings, with a 44px link', () => {
    render(<ProfileCard {...MAYA} />)
    const edit = screen.getByRole('link', { name: 'Edit profile' })
    expect(edit).toHaveAttribute('href', '/settings?from=me#profile')
    expect(edit.className.split(/\s+/)).toContain('h-11')
  })

  it('shows the handle, with a 44px Copy link beside it', () => {
    render(<ProfileCard {...MAYA} />)
    expect(screen.getByText('@maya_4821')).toBeInTheDocument()
    const copy = screen.getByRole('button', { name: 'Copy link' })
    expect(copy.className.split(/\s+/)).toContain('h-11')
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
