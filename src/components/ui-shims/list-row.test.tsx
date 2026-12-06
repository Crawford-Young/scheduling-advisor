import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { LIST_ROW_CLASS, ListRowLink } from './list-row'

vi.mock('@/components/layout/nav-progress', () => ({
  LinkPendingReporter: () => <span data-testid="pending-reporter" />,
}))

function tokens(element: Element): readonly string[] {
  return element.className.split(/\s+/)
}

describe('ListRowLink', () => {
  it('is one link to its destination, named by its label and detail', () => {
    render(
      <ul>
        <ListRowLink href="/tokens" icon={<svg data-testid="icon" />} label="Tokens" detail="42" />
      </ul>,
    )
    const link = screen.getByRole('link', { name: /Tokens/ })
    expect(link).toHaveAttribute('href', '/tokens')
    expect(link).toHaveTextContent('Tokens42')
    expect(screen.getByTestId('icon')).toBeInTheDocument()
  })

  it('renders inside a list item so a list of rows reads as one list', () => {
    render(
      <ul>
        <ListRowLink href="/settings" icon={null} label="Settings" />
      </ul>,
    )
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('reports a pending navigation from inside the link (NavProgress contract)', () => {
    render(
      <ul>
        <ListRowLink href="/settings" icon={null} label="Settings" />
      </ul>,
    )
    expect(screen.getByRole('link')).toContainElement(screen.getByTestId('pending-reporter'))
  })

  it('omits the detail when none is given', () => {
    render(
      <ul>
        <ListRowLink href="/settings" icon={null} label="Settings" />
      </ul>,
    )
    expect(screen.getByRole('link')).toHaveTextContent(/^Settings$/)
  })

  it('is at least 48px tall and spans the row, so the whole row is the target', () => {
    render(
      <ul>
        <ListRowLink href="/settings" icon={null} label="Settings" />
      </ul>,
    )
    expect(tokens(screen.getByRole('link'))).toEqual(
      expect.arrayContaining(['min-h-12', 'w-full', 'flex']),
    )
    expect(tokens(screen.getByRole('link')).join(' ')).toBe(LIST_ROW_CLASS)
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <ul>
          <ListRowLink href="/tokens" icon={null} label="Tokens" detail="42" />
        </ul>
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
