import { render, act, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ConversationTable } from '@/components/reflections/conversation-table'

// Real library Table, Badge and Button (conversation-table.test.tsx mocks
// them): the markup axe reads is the markup that ships.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/server/actions/conversations', () => ({ deleteConversation: vi.fn() }))

const THEMES = ['dark', 'light'] as const

const conversations = [
  {
    id: 'conv-1',
    type: 'general' as const,
    model: 'sonnet' as const,
    title: 'Planning the week',
    createdAt: new Date('2026-06-01'),
    updatedAt: new Date('2026-06-01'),
    lastMessagePreview: 'Let us look at Monday',
  },
  {
    id: 'conv-2',
    type: 'check_in' as const,
    model: 'sonnet' as const,
    title: null,
    createdAt: new Date('2026-06-02'),
    updatedAt: new Date('2026-06-02'),
    lastMessagePreview: '',
  },
]

afterEach(() => {
  document.documentElement.className = ''
})

describe('ConversationTable accessibility', () => {
  it.each(THEMES)('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.className = theme
    render(
      <main>
        <ConversationTable conversations={conversations} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

describe('ConversationTable delete tooltip', () => {
  it('says "Delete" on keyboard focus, keeping the button’s full name', () => {
    render(
      <ConversationTable
        conversations={[
          {
            id: 'conv-tip',
            type: 'general',
            model: 'sonnet',
            title: 'Trip notes',
            createdAt: new Date('2026-06-01'),
            updatedAt: new Date('2026-06-01'),
            lastMessagePreview: '',
          },
        ]}
      />,
    )
    const button = screen.getByRole('button', { name: 'Delete conversation: Trip notes' })
    act(() => button.focus())
    expect(screen.getByRole('tooltip').textContent).toBe('Delete')
  })
})
