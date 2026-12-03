import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import type { DetailView } from '@/lib/detail-views'
import { EventDetailsView } from './event-details-view'

const THEMES = ['dark', 'light'] as const

const VIEWS: readonly DetailView[] = [
  { id: 'n', kind: 'note', text: 'Line one\nLine two' },
  {
    id: 'c',
    kind: 'checklist',
    label: 'Bring',
    items: [
      { id: 'c1', text: 'Towel', done: true },
      { id: 'c2', text: 'Water', done: false },
    ],
  },
  { id: 'l', kind: 'link', label: 'Join call', url: 'https://meet.example.com/abc' },
]

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('EventDetailsView', () => {
  it('renders a note with its line breaks kept', () => {
    render(<EventDetailsView views={VIEWS} />)
    const note = screen.getByText(/Line one/)
    expect(note.textContent).toBe('Line one\nLine two')
    expect(note).toHaveClass('whitespace-pre-wrap')
  })

  it('renders a checklist read-only, each item saying whether it is done', () => {
    render(<EventDetailsView views={VIEWS} />)
    const list = screen.getByRole('list', { name: 'Bring' })
    const items = within(list).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Done: Towel')
    expect(items[1]).toHaveTextContent('Not done: Water')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('renders an https link opening in a new tab with noopener noreferrer', () => {
    render(<EventDetailsView views={VIEWS} />)
    const link = screen.getByRole('link', { name: /Join call/ })
    expect(link).toHaveAttribute('href', 'https://meet.example.com/abc')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link).toHaveAccessibleName('Join call (opens in a new tab)')
  })

  it('re-checks the protocol at render: any other scheme is plain text, never an href', () => {
    render(
      <EventDetailsView
        views={[
          { id: 'a', kind: 'link', label: 'Script', url: 'javascript:alert(1)' },
          { id: 'b', kind: 'link', label: 'Plain', url: 'http://example.com' },
        ]}
      />,
    )
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('Script')).toBeInTheDocument()
    expect(screen.getByText('Plain')).toBeInTheDocument()
    expect(document.querySelector('[href]')).toBeNull()
  })

  it('has no axe violations in either theme', async () => {
    render(
      <main>
        <EventDetailsView views={VIEWS} />
      </main>,
    )
    for (const theme of THEMES) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
