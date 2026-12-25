import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FreshChat } from './fresh-chat'

const refreshMock = vi.hoisted(() => vi.fn())
// One router object, as Next gives.
const router = vi.hoisted(() => ({ refresh: refreshMock }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))

const mounts = { count: 0 }

/** Like useChat: the stored messages are read once, at mount. */
function StandInChat({ messages }: { readonly messages: string }): React.JSX.Element {
  const [shown] = React.useState(messages)
  React.useEffect(() => {
    mounts.count += 1
  }, [])
  return (
    <div>
      <p data-testid="messages">{shown}</p>
      <textarea aria-label="Message Cy" />
    </div>
  )
}

function payload(payloadId: string, messages: string): React.JSX.Element {
  return (
    <FreshChat payloadId={payloadId} skeleton={<div data-testid="skeleton" />}>
      <StandInChat messages={messages} />
    </FreshChat>
  )
}

let onLine = true

describe('FreshChat', () => {
  beforeEach(() => {
    refreshMock.mockReset()
    mounts.count = 0
    onLine = true
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => onLine)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('draws a first visit at once, with no second server render', () => {
    render(payload('first', 'Hello'))
    expect(screen.getByTestId('messages')).toHaveTextContent('Hello')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('never draws a payload shown before: it says so, asks once and draws the new one', () => {
    render(payload('back-1', 'Old')).unmount()
    mounts.count = 0

    const { rerender } = render(payload('back-1', 'Old'))
    expect(screen.queryByTestId('messages')).not.toBeInTheDocument()
    expect(screen.getByTestId('skeleton')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading the newest messages…')
    // The same payload drawn again (a parent render) asks for nothing more.
    rerender(payload('back-1', 'Old'))
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(mounts.count).toBe(0)

    rerender(payload('back-2', 'Old, then new'))
    expect(screen.getByTestId('messages')).toHaveTextContent('Old, then new')
    expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(mounts.count).toBe(1)
  })

  it('keeps an open chat and its draft through a refresh, and through an old payload', async () => {
    const { rerender } = render(payload('open-1', 'Hello'))
    const composer = screen.getByRole('textbox', { name: 'Message Cy' })
    await userEvent.type(composer, 'half a thought')

    rerender(payload('open-2', 'Hello again'))
    rerender(payload('open-1', 'Hello'))
    expect(screen.getByRole('textbox', { name: 'Message Cy' })).toBe(composer)
    expect(composer).toHaveValue('half a thought')
    expect(mounts.count).toBe(1)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('knows a payload that reached an open chat by a refresh as shown', () => {
    const { rerender, unmount } = render(payload('poll-1', 'Hello'))
    rerender(payload('poll-2', 'Hello'))
    unmount()

    render(payload('poll-2', 'Hello'))
    expect(screen.queryByTestId('messages')).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('asks again when the payload that arrives while it waits was shown before too', () => {
    render(payload('two-1', 'Older')).unmount()
    render(payload('two-2', 'Old')).unmount()

    const { rerender } = render(payload('two-2', 'Old'))
    rerender(payload('two-1', 'Older'))
    expect(screen.queryByTestId('messages')).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(2)

    rerender(payload('two-3', 'New'))
    expect(screen.getByTestId('messages')).toHaveTextContent('New')
    expect(refreshMock).toHaveBeenCalledTimes(2)
  })

  // A refresh that cannot reach the server makes Next load the whole page, which
  // offline is the browser's own error page.
  it('offline, draws the payload it has and asks for nothing', () => {
    render(payload('offline-1', 'Old')).unmount()
    onLine = false
    render(payload('offline-1', 'Old'))
    expect(screen.getByTestId('messages')).toHaveTextContent('Old')
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('under StrictMode, draws a first visit and asks once on a return', () => {
    const strict = (id: string): React.JSX.Element => (
      <React.StrictMode>{payload(id, id)}</React.StrictMode>
    )
    const first = render(strict('strict-1'))
    expect(screen.getByTestId('messages')).toHaveTextContent('strict-1')
    expect(refreshMock).not.toHaveBeenCalled()
    first.unmount()

    const { rerender } = render(strict('strict-1'))
    expect(screen.queryByTestId('messages')).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(1)
    rerender(strict('strict-2'))
    expect(screen.getByTestId('messages')).toHaveTextContent('strict-2')
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('hydrates the server HTML without a mismatch', async () => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(payload('ssr-1', 'Hello'))
    document.body.append(container)
    const recovered = vi.fn()
    const { hydrateRoot } = await import('react-dom/client')
    const root = await act(async () =>
      hydrateRoot(container, payload('ssr-1', 'Hello'), { onRecoverableError: recovered }),
    )
    expect(recovered).not.toHaveBeenCalled()
    expect(container).toHaveTextContent('Hello')
    expect(refreshMock).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    container.remove()
  })
})
