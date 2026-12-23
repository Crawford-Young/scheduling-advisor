import { act, render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ConversationTable } from '@/components/reflections/conversation-table'
import { deleteConversation } from '@/server/actions/conversations'

const pushMock = vi.fn()
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('next/link', () => ({
  default: ({ href, children, onClick, className }: React.ComponentProps<'a'>) => (
    <a href={href} onClick={onClick} className={className}>
      {children}
    </a>
  ),
}))

vi.mock('@/server/actions/conversations', () => ({
  deleteConversation: vi.fn().mockResolvedValue({}),
}))

vi.mock('@/lib/ui', async () => {
  const { ConfirmDialog, EmptyPanel } = await vi.importActual<typeof import('@/lib/ui')>('@/lib/ui')
  return {
    ConfirmDialog,
    EmptyPanel,
    toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
    Badge: ({
      children,
      variant,
      className,
    }: {
      children: React.ReactNode
      variant?: string
      className?: string
    }) => (
      <span data-variant={variant} className={className}>
        {children}
      </span>
    ),
    Button: ({
      children,
      onClick,
      disabled,
      ...p
    }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button onClick={onClick} disabled={disabled} {...p}>
        {children}
      </button>
    ),
    Table: ({ children }: { children: React.ReactNode }) => <table>{children}</table>,
    TableBody: ({ children }: { children: React.ReactNode }) => <tbody>{children}</tbody>,
    TableCell: ({ children, className }: { children: React.ReactNode; className?: string }) => (
      <td className={className}>{children}</td>
    ),
    TableHead: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
      <th className={className}>{children}</th>
    ),
    TableHeader: ({ children }: { children: React.ReactNode }) => <thead>{children}</thead>,
    TableRow: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
      <tr onClick={onClick}>{children}</tr>
    ),
  }
})

const conversations = [
  {
    id: 'conv-1',
    type: 'general' as const,
    model: 'sonnet' as const,
    title: 'My first chat',
    createdAt: new Date('2026-06-01'),
    updatedAt: new Date('2026-06-01'),
    lastMessagePreview: 'Hello world',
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

describe('ConversationTable', () => {
  beforeEach(() => {
    pushMock.mockClear()
    toastErrorMock.mockReset()
    vi.mocked(deleteConversation).mockClear()
    window.sessionStorage.clear()
  })

  it('shows empty state when no conversations', () => {
    render(<ConversationTable conversations={[]} />)
    expect(screen.getByText('No conversations yet')).toBeInTheDocument()
    expect(screen.getByText(/new conversation/i)).toBeInTheDocument()
    expect(screen.queryByText(/no matching conversations/i)).not.toBeInTheDocument()
  })

  it('shows a no-match state when a filter yields nothing', () => {
    render(<ConversationTable conversations={[]} filtered />)
    expect(screen.getByText('No matching conversations')).toBeInTheDocument()
    expect(screen.getByText('Try a different search or type.')).toBeInTheDocument()
    expect(screen.queryByText(/no conversations yet/i)).not.toBeInTheDocument()
  })

  it('points the empty state only at New conversation, which every screen size has', () => {
    render(<ConversationTable conversations={[]} />)
    expect(screen.getByText('Start one with New conversation.')).toBeInTheDocument()
    expect(screen.queryByText(/chat button/i)).not.toBeInTheDocument()
  })

  it('centres either empty state as one panel with a decorative icon', () => {
    const { container } = render(<ConversationTable conversations={[]} filtered />)
    const panel = screen.getByTestId('reflections-empty')
    expect(panel).toHaveClass('items-center', 'text-center')
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('drops the Type column below sm and Preview below md, so phone rows fit', () => {
    render(<ConversationTable conversations={conversations} />)
    const [typeHead, , , previewHead] = screen.getAllByRole('columnheader')
    expect(typeHead).toHaveClass('hidden', 'sm:table-cell')
    expect(previewHead).toHaveClass('hidden', 'md:table-cell')
    expect(screen.getByText('Daily Check-in').closest('td')).toHaveClass('hidden', 'sm:table-cell')
  })

  it('uses the dense data row: px-3 cells, 48px rows (py-1 around the 40px button)', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('My first chat').closest('td')).toHaveClass('px-3', 'py-1')
    expect(screen.getAllByRole('columnheader')[1]).toHaveClass('px-3')
  })

  it('lets Preview take the free width and shrinks the delete column to its button', () => {
    render(<ConversationTable conversations={conversations} />)
    const deleteCell = screen.getByRole('button', { name: 'Delete conversation: My first chat' })
    // No side padding: the 40px button's own box is the gutter, so phone rows fit.
    expect(deleteCell.closest('td')).toHaveClass('w-px', 'px-0')
    expect(screen.getByText('—').closest('td')).toHaveClass('w-full')
  })

  it('renders conversation rows', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('My first chat')).toBeInTheDocument()
  })

  it('re-renders rows when the conversations prop changes', () => {
    const { rerender } = render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('Untitled')).toBeInTheDocument()

    rerender(<ConversationTable conversations={[conversations[0]!]} filtered />)
    expect(screen.getByText('My first chat')).toBeInTheDocument()
    expect(screen.queryByText('Untitled')).not.toBeInTheDocument()

    rerender(<ConversationTable conversations={[]} filtered />)
    expect(screen.queryByText('My first chat')).not.toBeInTheDocument()
    expect(screen.getByText('No matching conversations')).toBeInTheDocument()
  })

  it('shows "Untitled" for null title', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('Untitled')).toBeInTheDocument()
  })

  it('shows "—" for empty preview', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('—')).toBeInTheDocument()
  })

  // Token tones (contrast-checked in both themes), not raw blue/purple palette
  // classes, which measured under 4.5:1 on the light theme.
  it('shows check_in badge for check_in type in the accent-subtle tone', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('Daily Check-in')).toHaveClass(
      'bg-accent-subtle',
      'text-accent-subtle-foreground',
    )
  })

  it('shows General badge for general type as a neutral secondary badge', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(screen.getByText('General')).toHaveAttribute('data-variant', 'secondary')
  })

  it('names each delete button for its conversation, Untitled included', () => {
    render(<ConversationTable conversations={conversations} />)
    expect(
      screen.getByRole('button', { name: 'Delete conversation: My first chat' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Delete conversation: Untitled' }),
    ).toBeInTheDocument()
  })

  it('opens each conversation through a focusable link in the title cell', () => {
    render(<ConversationTable conversations={conversations} />)
    const first = screen.getByRole('link', { name: 'My first chat' })
    expect(first).toHaveAttribute('href', '/chat/conv-1')
    expect(first.closest('td')).not.toBeNull()
    expect(screen.getByRole('link', { name: 'Untitled' })).toHaveAttribute('href', '/chat/conv-2')
    first.focus()
    expect(first).toHaveFocus()
  })

  it('does not also push the route when the title link is clicked', () => {
    render(<ConversationTable conversations={[conversations[0]!]} />)
    fireEvent.click(screen.getByRole('link', { name: 'My first chat' }))
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('navigates to conversation on row click', () => {
    render(<ConversationTable conversations={[conversations[0]!]} />)
    const row = screen.getAllByRole('row')[1]!
    fireEvent.click(row)
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-1')
  })

  it('asks for confirmation before deleting, without navigating', () => {
    render(<ConversationTable conversations={[conversations[0]!]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete conversation/i }))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByText('Delete this conversation?')).toBeInTheDocument()
    expect(deleteConversation).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    // The open dialog hides the page behind it from assistive tech; the row is still there.
    expect(screen.getByRole('link', { name: 'My first chat', hidden: true })).toBeInTheDocument()
  })

  it('keeps the conversation when the dialog is cancelled', () => {
    render(<ConversationTable conversations={[conversations[0]!]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete conversation/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(deleteConversation).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'My first chat' })).toBeInTheDocument()
  })

  it('deletes and removes the row when the dialog is confirmed', async () => {
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(pushMock).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(deleteConversation).toHaveBeenCalledWith('conv-1')
      expect(screen.queryByText('My first chat')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Untitled')).toBeInTheDocument()
  })

  // #898 b12: a deleted conversation leaves no composer draft key behind.
  it('removes the conversation composer draft once the delete succeeds', async () => {
    window.sessionStorage.setItem('chat-composer-draft:conv-1', 'draft')
    window.sessionStorage.setItem('chat-composer-draft:conv-2', 'other')
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => {
      expect(window.sessionStorage.getItem('chat-composer-draft:conv-1')).toBeNull()
    })
    expect(window.sessionStorage.getItem('chat-composer-draft:conv-2')).toBe('other')
  })

  it('keeps the draft when the delete returns an error or throws', async () => {
    window.sessionStorage.setItem('chat-composer-draft:conv-1', 'draft')
    vi.mocked(deleteConversation).mockResolvedValueOnce({ error: 'not_found' })
    const first = render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    expect(window.sessionStorage.getItem('chat-composer-draft:conv-1')).toBe('draft')
    first.unmount()
    vi.mocked(deleteConversation).mockRejectedValueOnce(new Error('Forbidden'))
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(2))
    expect(window.sessionStorage.getItem('chat-composer-draft:conv-1')).toBe('draft')
  })

  it('keeps a deleted row hidden when a stale prop still carries it', async () => {
    const { rerender } = render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => {
      expect(screen.queryByText('My first chat')).not.toBeInTheDocument()
    })
    rerender(<ConversationTable conversations={[...conversations]} />)
    expect(screen.queryByText('My first chat')).not.toBeInTheDocument()
  })

  // aria-disabled, not native disabled: a focused trash button keeps its focus.
  it('holds the other delete buttons with aria-disabled while a delete is pending', async () => {
    let land: (result: object) => void = () => undefined
    vi.mocked(deleteConversation).mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const other = screen.getByRole('button', { name: 'Delete conversation: Untitled' })
    other.focus()
    await vi.waitFor(() => expect(other).toHaveAttribute('aria-disabled', 'true'))
    expect(other).not.toBeDisabled()
    expect(other).toHaveFocus()
    expect(other).toHaveClass('aria-disabled:cursor-not-allowed', 'aria-disabled:opacity-50')
    // A press while held opens no second dialog.
    fireEvent.click(other)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await act(async () => land({}))
    expect(other).toHaveAttribute('aria-disabled', 'false')
    fireEvent.click(other)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('restores the row and shows the toast when the action returns an error', async () => {
    vi.mocked(deleteConversation).mockResolvedValueOnce({ error: 'not_found' })
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the conversation. Try again.')
    })
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('link', { name: 'My first chat' })).toBeInTheDocument()
  })

  it('restores the row and shows a generic toast when the delete fails', async () => {
    vi.mocked(deleteConversation).mockRejectedValueOnce(new Error('Forbidden'))
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not delete the conversation. Try again.')
    })
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(toastErrorMock.mock.calls)).not.toContain('Forbidden')
    expect(screen.getByRole('link', { name: 'My first chat' })).toBeInTheDocument()
    expect(screen.getByText('Untitled')).toBeInTheDocument()
  })
})
