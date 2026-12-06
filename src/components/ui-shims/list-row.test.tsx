import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { LIST_ROW_CLASS, ListRow, ListRowLink } from './list-row'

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

describe('ListRow', () => {
  it('is one list item holding its leading mark, title, meta line and trailing controls', () => {
    render(
      <ul>
        <ListRow
          leading={<span data-testid="dot" />}
          title="Morning run"
          titleSuffix={<span data-testid="lock" />}
          meta="Mon/Wed/Fri · 9:00 AM"
          trailing={<button type="button">Edit</button>}
        />
      </ul>,
    )
    const item = screen.getByRole('listitem')
    expect(item).toHaveTextContent('Morning run')
    expect(item).toHaveTextContent('Mon/Wed/Fri · 9:00 AM')
    expect(item).toContainElement(screen.getByTestId('dot'))
    expect(item).toContainElement(screen.getByTestId('lock'))
    expect(item).toContainElement(screen.getByRole('button', { name: 'Edit' }))
  })

  it('truncates a long title on one line instead of widening the row', () => {
    render(
      <ul>
        <ListRow title="A very long habit title" />
      </ul>,
    )
    expect(tokens(screen.getByText('A very long habit title'))).toEqual(
      expect.arrayContaining(['truncate', 'min-w-0']),
    )
  })

  it('is at least 48px tall and is not itself a hover target: its controls are', () => {
    render(
      <ul>
        <ListRow title="Read" />
      </ul>,
    )
    const item = screen.getByRole('listitem')
    expect(tokens(item)).toEqual(expect.arrayContaining(['min-h-12', 'w-full', 'flex']))
    expect(tokens(item)).not.toContain('hover:bg-muted')
  })

  it('omits the meta line when none is given', () => {
    render(
      <ul>
        <ListRow title="Read" />
      </ul>,
    )
    expect(screen.getByRole('listitem')).toHaveTextContent(/^Read$/)
  })

  it('passes axe', async () => {
    const { container } = render(
      <main>
        <ul>
          <ListRow title="Read" meta="Daily" trailing={<button type="button">Edit</button>} />
        </ul>
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
