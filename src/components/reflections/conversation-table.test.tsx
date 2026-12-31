import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { deleteConversation } from '@/server/actions/conversations'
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

  it.each([
    ['a row is left', 2],
    ['the list empties', 1],
  ])('does not scroll after a pointer delete when %s', async (_case, count) => {
    render(<ConversationTable conversations={rows.slice(0, count)} />)
    fireEvent.pointerDown(document.body)
    fireEvent.click(bin('a'))
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() => expect(focus).toHaveBeenCalledWith({ preventScroll: true }))
    focus.mockRestore()
  })

  it('does not scroll to a refused row after a pointer delete', async () => {
    vi.mocked(deleteConversation).mockResolvedValueOnce({ error: 'no' } as never)
    render(<ConversationTable conversations={rows.slice(0, 1)} />)
    fireEvent.pointerDown(document.body)
    fireEvent.click(bin('a'))
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })

    await waitFor(() => expect(bin('a')).toHaveFocus())
    expect(focus.mock.contexts).toContain(bin('a'))
    expect(focus.mock.calls[focus.mock.contexts.indexOf(bin('a'))]).toEqual([
      { preventScroll: true },
    ])
    focus.mockRestore()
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

  it('returns focus to the only row when its delete is refused', async () => {
    let refuse: (value: { error: string }) => void = () => undefined
    vi.mocked(deleteConversation).mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = resolve as typeof refuse
      }) as never,
    )
    render(<ConversationTable conversations={rows.slice(0, 1)} />)
    fireEvent.click(bin('a'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(document.activeElement).toContainElement(screen.getByTestId('reflections-empty')),
    )

    await act(async () => refuse({ error: 'no' }))

    expect(bin('a')).toHaveFocus()
  })

  it('leaves focus on the neighbor when a refused row returns', async () => {
    let refuse: (value: { error: string }) => void = () => undefined
    vi.mocked(deleteConversation).mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = resolve as typeof refuse
      }) as never,
    )
    render(<ConversationTable conversations={rows} />)
    fireEvent.click(bin('a'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(bin('b')).toHaveFocus())

    await act(async () => refuse({ error: 'no' }))

    expect(bin('a')).toBeInTheDocument()
    expect(bin('b')).toHaveFocus()
  })

  it('returns focus to the row it was asked from on Cancel', async () => {
    render(<ConversationTable conversations={rows} />)
    bin('b').focus()
    fireEvent.click(bin('b'))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(bin('b')).toHaveFocus())
  })
})
