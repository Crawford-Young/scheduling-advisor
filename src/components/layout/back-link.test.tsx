import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BackLink } from './back-link'

describe('BackLink (#804)', () => {
  it('links to the parent, named by it, with a hidden arrow', () => {
    render(<BackLink href="/me" label="Me" />)
    const link = screen.getByRole('link', { name: 'Me' })
    expect(link).toHaveAttribute('href', '/me')
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  // A 44px tap target on phones, as ChatHeader's back button.
  it('is a 44px target on phones and lines its text up with the page', () => {
    render(<BackLink href="/calendar" label="Calendar" />)
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveClass('max-md:h-11', '-ml-3')
  })
})
