import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import { RecentConversations } from './recent-conversations'

const PLANNING = { id: 'c9', title: 'Planning my week', type: 'general' as const }
const CHECK_IN = { id: 'c3', title: null, type: 'check_in' as const }

describe('RecentConversations', () => {
  it('links each past conversation to its own chat page, newest first as given', () => {
    render(<RecentConversations conversations={[PLANNING, CHECK_IN]} />)
    const list = screen.getByRole('navigation', { name: 'Recent conversations' })
    const links = within(within(list).getByRole('list')).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/chat/c9', '/chat/c3'])
    expect(links[0]).toHaveTextContent('Planning my week')
  })

  it('names an untitled conversation and marks a daily check-in', () => {
    render(<RecentConversations conversations={[CHECK_IN]} />)
    const link = within(screen.getByRole('list')).getByRole('link')
    expect(link).toHaveTextContent('Untitled')
    expect(link).toHaveTextContent('Daily check-in')
  })

  it('points at Reflections for the full history', () => {
    render(<RecentConversations conversations={[PLANNING]} />)
    expect(screen.getByRole('link', { name: 'All reflections' })).toHaveAttribute(
      'href',
      '/reflections',
    )
  })

  it('labels each list by its own heading, so two on one page never share an id', () => {
    render(
      <>
        <RecentConversations conversations={[PLANNING]} />
        <RecentConversations conversations={[CHECK_IN]} />
      </>,
    )
    const ids = screen
      .getAllByRole('navigation', { name: 'Recent conversations' })
      .map((nav) => nav.getAttribute('aria-labelledby'))
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(document.getElementById(id!)).toHaveTextContent('Recent')
  })

  it('renders nothing with no past conversations', () => {
    const { container } = render(<RecentConversations conversations={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <main>
        <RecentConversations conversations={[PLANNING, CHECK_IN]} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
