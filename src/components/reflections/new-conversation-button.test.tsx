import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as React from 'react'
import { NewConversationButton } from './new-conversation-button'
import { reportError } from '@/lib/report-error'

const pushMock = vi.fn()
const openNewConversationMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),

  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/server/actions/conversations', () => ({
  openNewConversation: (...args: readonly unknown[]) => openNewConversationMock(...args),
}))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

const OPEN_FAILED = "Couldn't open a new chat. Try again."

interface BoundaryState {
  readonly caught: boolean
}

// Stands in for the segment error boundary, which replaces the whole page.
class Boundary extends React.Component<React.PropsWithChildren, BoundaryState> {
  override state: BoundaryState = { caught: false }

  static getDerivedStateFromError(): BoundaryState {
    return { caught: true }
  }

  override render(): React.ReactNode {
    return this.state.caught ? <p>Page replaced</p> : this.props.children
  }
}

describe('NewConversationButton', () => {
  beforeEach(() => {
    pushMock.mockClear()
    vi.mocked(reportError).mockClear()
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

  it('is aria-disabled while the action is pending and asks once for two presses', async () => {
    let resolveOpen: (value: { id: string }) => void = () => {}
    openNewConversationMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve
        }),
    )

    render(<NewConversationButton />)
    const button = screen.getByRole('button', { name: 'New conversation' })
    button.focus()
    // The first press holds the button before the second can land.
    fireEvent.click(button)
    fireEvent.click(button)

    // aria-disabled, not native disabled: the pressed button keeps its focus.
    await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    expect(button).not.toBeDisabled()
    expect(button).toHaveFocus()
    expect(button).toHaveClass('aria-disabled:cursor-not-allowed', 'aria-disabled:opacity-50')
    fireEvent.click(button)
    expect(openNewConversationMock).toHaveBeenCalledOnce()
    expect(pushMock).not.toHaveBeenCalled()

    resolveOpen({ id: 'conv-new' })
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledWith('/chat/conv-new'))
    expect(pushMock).toHaveBeenCalledOnce()
  })

  // The transition stays pending through the navigation it starts, so the button
  // holds after the action has landed, too.
  it('takes no press between the open landing and the transition ending', async () => {
    render(<NewConversationButton />)
    const button = screen.getByRole('button', { name: 'New conversation' })
    pushMock.mockImplementationOnce(() => queueMicrotask(() => fireEvent.click(button)))
    fireEvent.click(button)
    await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'false'))
    expect(openNewConversationMock).toHaveBeenCalledOnce()
  })

  // #266: a host (the /chat list's sheet) hears of an open only once it has
  // navigated, so a failed open leaves the host, and its alert, as they were.
  it('calls onOpened once, after the push, when the open succeeds', async () => {
    const onOpened = vi.fn()
    render(<NewConversationButton onOpened={onOpened} />)
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(onOpened).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(onOpened).toHaveBeenCalledOnce())
    expect(pushMock.mock.invocationCallOrder[0]).toBeLessThan(onOpened.mock.invocationCallOrder[0]!)
  })

  it('never calls onOpened when the open fails', async () => {
    openNewConversationMock.mockRejectedValueOnce(new Error('down'))
    const onOpened = vi.fn()
    render(<NewConversationButton onOpened={onOpened} />)
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    await screen.findByRole('alert')
    expect(onOpened).not.toHaveBeenCalled()
  })

  // #266: a failed open says so beside the button and leaves the page as it
  // was, so nothing unsaved on it is lost to the segment error boundary.
  it('shows a failed open inline, keeping the page, and navigates nowhere', async () => {
    const failure = new Error('down')
    openNewConversationMock.mockRejectedValueOnce(failure)
    render(
      <Boundary>
        <input aria-label="Unsaved note" defaultValue="half a thought" />
        <NewConversationButton />
      </Boundary>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(OPEN_FAILED)
    expect(screen.queryByText('Page replaced')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Unsaved note')).toHaveValue('half a thought')
    expect(pushMock).not.toHaveBeenCalled()
    // Handled, so it is reported rather than lost.
    expect(reportError).toHaveBeenCalledExactlyOnceWith(failure)
    // The button takes the next press once the failed one has ended.
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'New conversation' })).toHaveAttribute(
        'aria-disabled',
        'false',
      ),
    )
  })

  it('clears the error when the next press opens the chat', async () => {
    openNewConversationMock.mockRejectedValueOnce(new Error('down'))
    render(<NewConversationButton />)
    const button = screen.getByRole('button', { name: 'New conversation' })
    fireEvent.click(button)
    await screen.findByRole('alert')
    await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'false'))
    fireEvent.click(button)
    await vi.waitFor(() => expect(pushMock).toHaveBeenCalledWith('/chat/conv-new'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
