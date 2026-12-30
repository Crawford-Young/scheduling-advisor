import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { SkipLink } from './skip-link'

function renderPage(): void {
  render(
    <>
      <SkipLink />
      <button type="button">Sidebar</button>
      <main>
        <button type="button">First in page</button>
      </main>
    </>,
  )
}

describe('SkipLink', () => {
  it('is the first Tab stop and moves focus to main, so the next Tab is in the page', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.tab()
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('main')).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'First in page' })).toHaveFocus()
  })

  it('leaves main unfocusable once focus moves on', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('link', { name: 'Skip to content' }))
    await user.tab()
    expect(screen.getByRole('main')).not.toHaveAttribute('tabindex')
  })

  it('does nothing on a page without main', async () => {
    const user = userEvent.setup()
    render(<SkipLink />)
    const link = screen.getByRole('link', { name: 'Skip to content' })
    await user.click(link)
    expect(link).toHaveFocus()
  })
})
