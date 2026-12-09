import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as React from 'react'
import { NewConversationButton } from './new-conversation-button'

const pushMock = vi.fn()
const openNewConversationMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/server/actions/conversations', () => ({
  openNewConversation: (...args: readonly unknown[]) => openNewConversationMock(...args),
}))

interface BoundaryState {
  readonly message: string | null
}

class Boundary extends React.Component<React.PropsWithChildren, BoundaryState> {
  override state: BoundaryState = { message: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { message: error.message }
  }

  override render(): React.ReactNode {
    return this.state.message === null ? (
      this.props.children
    ) : (
      <p>Could not open: {this.state.message}</p>
    )
  }
}

describe('NewConversationButton', () => {
  beforeEach(() => {
    pushMock.mockClear()
    openNewConversationMock.mockReset().mockResolvedValue({ id: 'conv-new' })
  })

  it('is a button labeled "New conversation", not a link to a page without a row', () => {
    render(<NewConversationButton />)
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // The chat has its own address from the start, so a reload or Back keeps it.
  it('opens the conversation the action returns at its own URL', async () => {
    render(<NewConversationButton />)
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledWith('/chat/conv-new'))
    // No argument: the action takes identity from the session alone.
    expect(openNewConversationMock).toHaveBeenCalledWith()
  })

  it('is disabled while the action is pending and asks once for two presses', async () => {
    let resolveOpen: (value: { id: string }) => void = () => {}
    openNewConversationMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve
        }),
    )

    render(<NewConversationButton />)
    const button = screen.getByRole('button', { name: 'New conversation' })
    // The first press disables the button before the second can land.
    fireEvent.click(button)
    fireEvent.click(button)

    await vi.waitFor(() => expect(button).toBeDisabled())
    expect(openNewConversationMock).toHaveBeenCalledOnce()
    expect(pushMock).not.toHaveBeenCalled()

    resolveOpen({ id: 'conv-new' })
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledWith('/chat/conv-new'))
    expect(pushMock).toHaveBeenCalledOnce()
  })

  // A failed open is the segment error boundary's to show (it offers a retry).
  it('hands a failed open to the error boundary and navigates nowhere', async () => {
    openNewConversationMock.mockRejectedValueOnce(new Error('down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <Boundary>
        <NewConversationButton />
      </Boundary>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(await screen.findByText('Could not open: down')).toBeInTheDocument()
    expect(pushMock).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})
