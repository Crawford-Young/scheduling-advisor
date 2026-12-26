import { act, render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ConversationTable } from '@/components/reflections/conversation-table'
import { deleteConversation } from '@/server/actions/conversations'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'

import { CONVERSATION_DELETED_EVENT } from '@/lib/chat/conversation-deleted'

const pushMock = vi.fn()
const toastErrorMock = vi.hoisted(() => vi.fn())
// Radix keeps a closing dialog mounted for its exit animation, so its buttons
// can still take a click; a test sets this to mirror that window.
const dialogState = vi.hoisted(() => ({ lingerOnClose: false }))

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

// The AlertDialog mock mirrors Radix: Cancel and Action both close the dialog
// through the root's onOpenChange, and Action also runs its own onClick.
vi.mock('@/lib/ui', async () => {
  const React = await import('react')
  const { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } =
    await vi.importActual<typeof import('@/lib/ui')>('@/lib/ui')
  const CloseContext = React.createContext<(open: boolean) => void>(() => undefined)
  return {
    toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
    TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipContent: () => null,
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
    // Real table primitives: the spacing checks read the library's own classes.
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    AlertDialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean
      onOpenChange: (open: boolean) => void
      children: React.ReactNode
    }) =>
      open || dialogState.lingerOnClose ? (
        <CloseContext.Provider value={onOpenChange}>
          <div role="alertdialog" data-state={open ? 'open' : 'closed'}>
            {children}
          </div>
        </CloseContext.Provider>
      ) : null,
    AlertDialogContent: ({
      children,
      className,
    }: {
      children: React.ReactNode
      className?: string
    }) => (
      <div data-testid="alert-content" className={className}>
        {children}
      </div>
    ),
    AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
    AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
    AlertDialogCancel: function Cancel({ children }: { children: React.ReactNode }) {
      const close = React.useContext(CloseContext)
      return <button onClick={() => close(false)}>{children}</button>
    },
    AlertDialogAction: function Action({
      children,
      onClick,
      ...p
    }: React.ComponentProps<'button'>) {
      const close = React.useContext(CloseContext)
      return (
        <button
          {...p}
          onClick={(e) => {
            onClick?.(e)
            close(false)
          }}
        >
          {children}
        </button>
      )
    },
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
    dialogState.lingerOnClose = false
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

  it('sets the date in the mono face from sm: only, so phone rows stay narrow', () => {
    render(<ConversationTable conversations={conversations} />)
    const cell = screen.getByRole('button', { name: 'Delete conversation: My first chat' })
    const date = cell.closest('tr')!.querySelector('.whitespace-nowrap')
    expect(date).toHaveClass('tabular-nums', 'sm:font-mono')
    expect(date).not.toHaveClass('font-mono')
  })

  it('keeps the library spacing on the data cells, with no override', () => {
    render(<ConversationTable conversations={conversations} />)
    const dataCells = [
      screen.getByText('Daily Check-in'), // Type
      screen.getByText('My first chat'), // Title
      screen.getAllByText(/2026/)[0]!, // Date
      screen.getByText('—'), // Preview
    ].map((content) => content.closest('td'))
    for (const cell of dataCells) {
      expect(cell).toHaveClass('h-12', 'px-3', 'py-1.5')
    }
    expect(screen.getAllByRole('columnheader')[1]).toHaveClass('h-10', 'px-3')
  })

  it('keeps py-1 on the delete cell, so its 40px button makes a 48px row', () => {
    render(<ConversationTable conversations={conversations} />)
    const deleteButton = screen.getByRole('button', { name: 'Delete conversation: My first chat' })
    expect(deleteButton.closest('td')).toHaveClass('px-0', 'py-1')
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

  // cybond-specs#5: one session's walk-through is not the daily check-in.
  it('shows a walk-through under its own name, in the check-in tone', () => {
    render(<ConversationTable conversations={[{ ...conversations[1]!, walkThrough: true }]} />)
    expect(screen.getByText('Walk-through')).toHaveClass(
      'bg-accent-subtle',
      'text-accent-subtle-foreground',
    )
    expect(screen.queryByText('Daily Check-in')).toBeNull()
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
    expect(screen.getByRole('link', { name: 'My first chat' })).toBeInTheDocument()
  })

  it('keeps the phone gutter on the confirm dialog', () => {
    render(<ConversationTable conversations={[conversations[0]!]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete conversation/i }))
    expect(screen.getByTestId('alert-content')).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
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

  it('tells the page which conversation was deleted, once the delete succeeds', async () => {
    const heard = vi.fn()
    const listener = (event: Event): void => heard((event as CustomEvent).detail)
    window.addEventListener(CONVERSATION_DELETED_EVENT, listener)
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith({ conversationId: 'conv-1' }))
    window.removeEventListener(CONVERSATION_DELETED_EVENT, listener)
  })

  it('tells the page nothing when the delete returns an error or throws', async () => {
    const heard = vi.fn()
    window.addEventListener(CONVERSATION_DELETED_EVENT, heard)
    vi.mocked(deleteConversation).mockResolvedValueOnce({ error: 'not_found' })
    const first = render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    first.unmount()
    vi.mocked(deleteConversation).mockRejectedValueOnce(new Error('Forbidden'))
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await vi.waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(2))
    expect(heard).not.toHaveBeenCalled()
    window.removeEventListener(CONVERSATION_DELETED_EVENT, heard)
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

  it('deletes once when Delete is clicked again while the dialog closes', async () => {
    dialogState.lingerOnClose = true
    render(<ConversationTable conversations={conversations} />)
    fireEvent.click(screen.getAllByRole('button', { name: /delete conversation/i })[0]!)
    const confirm = screen.getByRole('button', { name: 'Delete' })
    fireEvent.click(confirm)
    expect(screen.getByRole('alertdialog')).toHaveAttribute('data-state', 'closed')
    fireEvent.click(confirm)
    await vi.waitFor(() => {
      expect(deleteConversation).toHaveBeenCalledWith('conv-1')
    })
    expect(deleteConversation).toHaveBeenCalledTimes(1)
    // The second click hides nothing else: the other row stays.
    expect(screen.getByText('Untitled')).toBeInTheDocument()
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
