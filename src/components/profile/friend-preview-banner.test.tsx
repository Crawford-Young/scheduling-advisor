import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { FriendPreviewBanner } from './friend-preview-banner'

vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))

describe('FriendPreviewBanner', () => {
  it('says the page is the owner seen as a friend, and what that hides', () => {
    render(<FriendPreviewBanner />)
    const banner = screen.getByRole('region', { name: 'Friend preview' })
    expect(banner).toHaveTextContent('This is your profile as a friend sees it.')
    expect(banner).toHaveTextContent('Private events never show')
  })

  it('leaves the preview back to the Me tab with a 44px link', () => {
    render(<FriendPreviewBanner />)
    const done = screen.getByRole('link', { name: 'Done' })
    expect(done).toHaveAttribute('href', '/me')
    expect(done.className.split(/\s+/)).toContain('min-h-11')
  })

  it('passes axe', async () => {
    render(
      <main>
        <FriendPreviewBanner />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
