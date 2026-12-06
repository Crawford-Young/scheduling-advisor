import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ActiveSidebarItem } from './active-sidebar-item'

let pathname = '/calendar'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
vi.mock('@/components/layout/nav-progress', () => ({
  LinkPendingReporter: () => <span data-testid="pending-reporter" />,
}))
vi.mock('@/lib/ui', () => ({
  SidebarItem: ({
    children,
    isActive,
    label,
  }: {
    readonly children: React.ReactNode
    readonly isActive: boolean
    readonly label: string
  }) => (
    <div data-testid={`item-${label}`} data-active={String(isActive)}>
      {children}
    </div>
  ),
}))

function activeOf(label: string): string | null {
  return screen.getByTestId(`item-${label}`).getAttribute('data-active')
}

describe('ActiveSidebarItem', () => {
  beforeEach(() => {
    pathname = '/calendar'
  })

  it('wraps a real link with the pending reporter inside it', () => {
    render(<ActiveSidebarItem icon={null} label="Calendar" href="/calendar" />)
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', '/calendar')
    expect(link).toContainElement(screen.getByTestId('pending-reporter'))
  })

  it('is active on its own route and below it', () => {
    pathname = '/calendar/anything'
    render(<ActiveSidebarItem icon={null} label="Calendar" href="/calendar" />)
    expect(activeOf('Calendar')).toBe('true')
  })

  it('is inactive elsewhere', () => {
    pathname = '/habits'
    render(<ActiveSidebarItem icon={null} label="Calendar" href="/calendar" />)
    expect(activeOf('Calendar')).toBe('false')
  })

  it('is active on any of its extra prefixes', () => {
    pathname = '/tokens'
    render(
      <ActiveSidebarItem
        icon={null}
        label="Me"
        href="/me"
        activePrefixes={['/me', '/tokens', '/settings']}
      />,
    )
    expect(activeOf('Me')).toBe('true')
  })

  it('does not match a longer sibling segment', () => {
    pathname = '/u/adam'
    render(
      <ActiveSidebarItem icon={null} label="Me" href="/me" activePrefixes={['/me', '/u/ada']} />,
    )
    expect(activeOf('Me')).toBe('false')
  })
})
