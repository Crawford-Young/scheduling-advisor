import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BottomTabBar, type BottomTab } from './bottom-tab-bar'

let pathname = '/calendar'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
vi.mock('@/components/layout/nav-progress', () => ({
  LinkPendingReporter: () => <span data-testid="pending-reporter" />,
}))

const TABS: readonly BottomTab[] = [
  { label: 'Calendar', href: '/calendar', icon: <svg />, activePrefixes: ['/calendar'] },
  { label: 'Events', href: '/events', icon: <svg />, activePrefixes: ['/events'] },
  { label: 'Chat', href: '/reflections', icon: <svg />, activePrefixes: ['/reflections', '/chat'] },
  { label: 'Friends', href: '/friends', icon: <svg />, activePrefixes: ['/friends'] },
  { label: 'Me', href: '/me', icon: <svg />, activePrefixes: ['/me', '/tokens', '/settings'] },
]

function tokens(element: Element): readonly string[] {
  return element.className.split(/\s+/)
}

describe('BottomTabBar', () => {
  beforeEach(() => {
    pathname = '/calendar'
  })

  it('is its own view-transition group, so no route skeleton paints over it', () => {
    render(<BottomTabBar tabs={TABS} />)
    expect(screen.getByRole('navigation', { name: 'Main' })).toHaveClass('vt-cy-tab-bar')
  })

  it('is one labelled nav of links in the given order', () => {
    render(<BottomTabBar tabs={TABS} />)
    const nav = screen.getByRole('navigation', { name: 'Main' })
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual(TABS.map((tab) => [tab.label, tab.href]))
  })

  it.each(['/reflections', '/chat', '/chat/abc'])(
    'marks only the tab whose prefixes match as the current page (%s)',
    (path) => {
      pathname = path
      render(<BottomTabBar tabs={TABS} />)
      expect(screen.getByRole('link', { name: 'Chat' })).toHaveAttribute('aria-current', 'page')
      const others = screen.getAllByRole('link').filter((link) => link.textContent !== 'Chat')
      for (const link of others) expect(link).not.toHaveAttribute('aria-current')
    },
  )

  it('marks no tab on a route outside every tab', () => {
    pathname = '/sessions/abc'
    render(<BottomTabBar tabs={TABS} />)
    for (const link of screen.getAllByRole('link')) expect(link).not.toHaveAttribute('aria-current')
  })

  it('reports a pending navigation from inside each link (NavProgress contract)', () => {
    render(<BottomTabBar tabs={TABS} />)
    for (const link of screen.getAllByRole('link')) {
      expect(within(link).getByTestId('pending-reporter')).toBeInTheDocument()
    }
  })

  it('is a phone-only bar fixed to the bottom, clear of the home indicator', () => {
    render(<BottomTabBar tabs={TABS} />)
    expect(tokens(screen.getByRole('navigation'))).toEqual(
      expect.arrayContaining([
        'fixed',
        'inset-x-0',
        'bottom-0',
        'md:hidden',
        'pb-[env(safe-area-inset-bottom)]',
        // One height shared with the shell inset: the bar ends where main does.
        'h-(--tab-bar-clearance)',
      ]),
    )
  })

  it('gives every tab a full-cell target that fills the bar', () => {
    render(<BottomTabBar tabs={TABS} />)
    expect(tokens(screen.getByRole('list'))).toEqual(expect.arrayContaining(['grid', 'h-full']))
    for (const link of screen.getAllByRole('link')) {
      expect(tokens(link)).toEqual(expect.arrayContaining(['h-full', 'w-full']))
    }
  })

  it('passes axe', async () => {
    const { container } = render(<BottomTabBar tabs={TABS} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
