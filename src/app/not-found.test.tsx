import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'

import NotFound, { metadata } from './not-found'

describe('NotFound', () => {
  it('says the page was not found', () => {
    render(<NotFound />)
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument()
    expect(screen.getByText('There is no page at this address.')).toBeInTheDocument()
  })

  it('links back to the home page', () => {
    render(<NotFound />)
    expect(screen.getByRole('link', { name: 'Back to Cybond' })).toHaveAttribute('href', '/')
  })

  it('renders inside a main landmark', () => {
    render(<NotFound />)
    expect(screen.getByRole('main')).toBeInTheDocument()
  })

  it('has no axe violations', async () => {
    const { container } = render(<NotFound />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('not-found metadata', () => {
  it('has its own title', () => {
    expect(metadata.title).toBe('Page not found | Cybond')
  })

  // A missing page has no canonical address of its own.
  it('declares no canonical link', () => {
    expect(metadata.alternates).toBeUndefined()
  })
})
