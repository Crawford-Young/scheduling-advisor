import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AppShell } from '@/lib/ui'
import { SkipLink } from './skip-link'

describe('SkipLink', () => {
  it('is the first Tab stop and moves focus to main, so the next Tab is in the page', async () => {
    const user = userEvent.setup()
    render(
      <>
        <SkipLink />
        <button type="button">Sidebar</button>
        <AppShell sidebar={null} topbar={null}>
          <button type="button">First in page</button>
        </AppShell>
      </>,
    )
    await user.tab()
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('main')).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'First in page' })).toHaveFocus()
    // The shell's main stays the Tab stop the keyboard scrolls it by.
    expect(screen.getByRole('main')).toHaveAttribute('tabindex', '0')
  })

  it('does nothing on a page without main', async () => {
    const user = userEvent.setup()
    render(<SkipLink />)
    const link = screen.getByRole('link', { name: 'Skip to content' })
    await user.click(link)
    expect(link).toHaveFocus()
  })
})
