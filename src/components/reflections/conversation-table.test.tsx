import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConversationTable } from './conversation-table'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/server/actions/conversations', () => ({
  deleteConversation: vi.fn().mockResolvedValue({}),
}))

describe('ConversationTable — focus after the delete question', () => {
  const rows = ['a', 'b'].map((id) => ({
    id,
    title: `Chat ${id}`,
    type: 'general' as const,
    walkThrough: false,
    updatedAt: new Date('2027-01-01'),
    lastMessagePreview: '',
    model: 'm' as never,
    createdAt: new Date('2027-01-01'),
  }))
  const bin = (id: string): HTMLElement =>
    screen.getByRole('button', { name: `Delete conversation: Chat ${id}` })

  it.each([
    ['a', 'b'],
    ['b', 'a'],
  ])('after deleting %s focuses %s and says so', async (gone, next) => {
    render(<ConversationTable conversations={rows} />)
    fireEvent.click(bin(gone))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() => expect(bin(next)).toHaveFocus())
    expect(screen.getByRole('status')).toHaveTextContent('Conversation deleted.')
  })

  it('focuses the empty panel after the last one', async () => {
    render(<ConversationTable conversations={rows.slice(0, 1)} />)
    fireEvent.click(bin('a'))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() =>
      expect(document.activeElement).toContainElement(screen.getByTestId('reflections-empty')),
    )
  })

  it('returns focus to the row it was asked from on Cancel', async () => {
    render(<ConversationTable conversations={rows} />)
    bin('b').focus()
    fireEvent.click(bin('b'))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(bin('b')).toHaveFocus())
  })
})
