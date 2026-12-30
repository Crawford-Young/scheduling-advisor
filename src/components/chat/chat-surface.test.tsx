import type { CarriedProposal } from '@/lib/chat/pending-proposals'
import * as React from 'react'
import { forgetOpenCards } from '@/lib/chat/open-cards'
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { APICallError, type UIMessage } from 'ai'
import { ChatSurface, type ChatSurfaceProps } from './chat-surface'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { saveComposerDraft, takeComposerDraft } from '@/lib/chat/composer-draft'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import type { ConversationMessage } from '@/server/queries/conversations'
import type { AppEvent } from './tool-result-renderer'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

// ai@7 useChat mock — no input/handleSubmit/append/reload; the surface owns the
// controlled input and calls sendMessage / regenerate.
let useChatMessages: UIMessage[] = []
let useChatError: Error | undefined
let useChatStatus: 'ready' | 'submitted' | 'streaming' | 'error' = 'ready'
// The slice of ai@7's ChatOnFinishCallback options the surface reads.
interface FinishOptions {
  readonly messages: UIMessage[]
  readonly finishReason?: 'stop' | 'content-filter' | 'error'
  readonly isError?: boolean
}
let capturedOnFinish: ((options: FinishOptions) => Promise<void>) | undefined
let capturedOnError: ((error: Error) => void) | undefined
let capturedGenerateId: (() => string) | undefined
const sendMessageMock = vi.fn().mockResolvedValue(undefined)
const regenerateMock = vi.fn().mockResolvedValue(undefined)
const setMessagesMock = vi.fn()

interface UseChatConfig {
  readonly onFinish?: (options: FinishOptions) => Promise<void>
  readonly onError?: (error: Error) => void
  readonly transport?: unknown
  readonly messages?: UIMessage[]
  readonly generateId?: () => string
}

vi.mock('@ai-sdk/react', () => ({
  useChat: ({ onFinish, onError, generateId }: UseChatConfig) => {
    capturedOnFinish = onFinish
    capturedOnError = onError
    capturedGenerateId = generateId
    return {
      messages: useChatMessages,
      sendMessage: sendMessageMock,
      regenerate: regenerateMock,
      status: useChatStatus,
      error: useChatError,
      setMessages: setMessagesMock,
      clearError: vi.fn(),
      stop: vi.fn(),
      id: 'chat-1',
    }
  },
}))

// ai@7 DefaultChatTransport is mocked to capture its construction options so the
// wire-format adapter (prepareSendMessagesRequest) and the seeded body can be
// asserted without a real fetch.
interface TransportOptions {
  readonly api: string
  readonly body: unknown
  readonly prepareSendMessagesRequest: (opts: {
    messages: UIMessage[]
    body: Record<string, unknown>
    trigger?: 'submit-message' | 'regenerate-message'
  }) => { body: Record<string, unknown> }
}
let capturedTransportOptions: TransportOptions | undefined
vi.mock('ai', async (importOriginal) => ({
  APICallError: (await importOriginal<typeof import('ai')>()).APICallError,
  isToolUIPart: (await importOriginal<typeof import('ai')>()).isToolUIPart,
  getToolName: (await importOriginal<typeof import('ai')>()).getToolName,
  DefaultChatTransport: class {
    constructor(options: TransportOptions) {
      capturedTransportOptions = options
    }
  },
}))

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function messageText(message: UIMessage): string {
  return message.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('')
}

let capturedPanelSubmit: ((e?: React.FormEvent) => void) | undefined
let capturedAppend: ((message: { role: 'user'; content: string }) => void) | undefined
let capturedOnScheduleUpdate: ((weekStart: string, events: readonly AppEvent[]) => void) | undefined
let capturedOnItemConfirmed:
  | ((action: string, entityType: 'habit' | 'goal' | 'event', date?: string, time?: string) => void)
  | undefined
let capturedOnEventProposed: React.ComponentProps<typeof ChatSurface>['onEventProposed']
let capturedOnEventResolved: ChatSurfaceProps['onEventResolved']
let capturedInlineDayPreview: unknown
let capturedCarriedProposals: unknown

vi.mock('@/components/chat/chat-messages-panel', () => ({
  ChatMessagesPanel: ({
    messages,
    input,
    setInput,
    handleSubmit,
    isLoading,
    append,
    onScheduleUpdate,
    onItemConfirmed,
    onEventProposed,
    onEventResolved,
    carriedProposals,
    inlineDayPreview,
    inputReplacement,
    error,
    onRetry,
    onReload,
    loadingNote,
    composerError,
    showStarters,
  }: {
    messages: readonly UIMessage[]
    input: string
    setInput: (value: string) => void
    handleSubmit: (e?: React.FormEvent) => void
    isLoading: boolean
    append: (message: { role: 'user'; content: string }) => void
    onScheduleUpdate?: (weekStart: string, events: readonly AppEvent[]) => void
    onItemConfirmed?: (
      action: string,
      entityType: 'habit' | 'goal' | 'event',
      date?: string,
      time?: string,
    ) => void
    onEventProposed?: React.ComponentProps<typeof ChatSurface>['onEventProposed']
    onEventResolved?: ChatSurfaceProps['onEventResolved']
    carriedProposals?: unknown
    inlineDayPreview?: boolean
    inputReplacement?: React.ReactNode
    error?: Error
    onRetry?: () => void
    onReload?: () => void
    loadingNote?: string
    composerError?: string
    showStarters?: boolean
  }) => {
    capturedPanelSubmit = handleSubmit
    capturedAppend = append
    capturedOnScheduleUpdate = onScheduleUpdate
    capturedOnItemConfirmed = onItemConfirmed
    capturedOnEventProposed = onEventProposed
    capturedOnEventResolved = onEventResolved
    capturedCarriedProposals = carriedProposals
    capturedInlineDayPreview = inlineDayPreview
    return (
      <form
        data-testid="surface-form"
        data-loading={String(isLoading)}
        data-loading-note={loadingNote ?? ''}
        data-starters={String(showStarters)}
        onSubmit={handleSubmit}
      >
        {messages.map((m) => (
          <div key={m.id} data-testid="message">
            {messageText(m)}
          </div>
        ))}
        {error && (
          <div data-testid="panel-error">
            <span data-testid="panel-error-message">{error.message}</span>
            <button type="button" onClick={onRetry}>
              panel-retry
            </button>
          </div>
        )}
        <button type="button" onClick={onReload}>
          panel-reload
        </button>
        {composerError !== undefined && <p data-testid="composer-error">{composerError}</p>}
        {inputReplacement ?? (
          <>
            <textarea
              aria-label="chat input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button type="submit">send</button>
          </>
        )}
      </form>
    )
  },
}))

const getTokenBalanceActionMock = vi.fn().mockResolvedValue(50)
vi.mock('@/server/actions/tokens', () => ({
  getTokenBalanceAction: () => getTokenBalanceActionMock(),
}))

const START_FAILED = "Couldn't start the chat, so your message wasn't sent. Try again."

const reportErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError: reportErrorMock }))

// #485: the proxy answers a signed-out server action 401, thrown as this error.
const SIGNED_OUT = new Error(SIGNED_OUT_ACTION_MESSAGE)
const noticeSignedOutMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

const setConversationTitleMock = vi.fn()
vi.mock('@/server/actions/conversations', () => ({
  setConversationTitle: (id: string, title: string) => setConversationTitleMock(id, title),
}))

function uiMessage(id: string, role: 'user' | 'assistant', text: string): UIMessage {
  return { id, role, parts: [{ type: 'text', text }] }
}

const initialMessages: ConversationMessage[] = [
  { id: 'seed-1', role: 'user', content: 'Previously said' },
]
const existingConversation = { id: 'c1', title: 'Existing' } as const

function renderSurface(
  overrides: Partial<React.ComponentProps<typeof ChatSurface>> = {},
): ReturnType<typeof render> {
  return render(
    <ChatSurface
      conversation={existingConversation}
      initialMessages={initialMessages}
      initialTokenBalance={50}
      {...overrides}
    />,
  )
}

afterEach(forgetOpenCards)

describe('ChatSurface', () => {
  beforeEach(() => {
    // Each test's unmount keeps its composer's text for the chat's next opening.
    window.sessionStorage.clear()
    useChatMessages = []
    useChatError = undefined
    useChatStatus = 'ready'
    capturedOnFinish = undefined
    capturedOnError = undefined
    capturedGenerateId = undefined
    capturedTransportOptions = undefined
    capturedInlineDayPreview = undefined
    capturedCarriedProposals = undefined
    sendMessageMock.mockClear()
    regenerateMock.mockClear()
    reportErrorMock.mockClear()
    setMessagesMock.mockReset()
    getTokenBalanceActionMock.mockClear()
    getTokenBalanceActionMock.mockResolvedValue(50)
    setConversationTitleMock.mockClear()
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
  })

  it('renders the messages from useChat as data', () => {
    useChatMessages = [uiMessage('m1', 'user', 'Plan my week')]
    renderSurface()
    expect(screen.getByTestId('message')).toHaveTextContent('Plan my week')
  })

  it('seeds the transport body with the existing conversation id', () => {
    renderSurface()
    expect(capturedTransportOptions?.body).toEqual({ conversationId: 'c1' })
    expect(capturedTransportOptions?.api).toBe('/api/chat')
  })

  it('flattens UIMessage parts to { role, content } on the wire, dropping tool parts', () => {
    renderSurface()
    const prepared = capturedTransportOptions?.prepareSendMessagesRequest({
      messages: [
        {
          id: 'm1',
          role: 'user',
          parts: [
            { type: 'text', text: 'hi' },
            {
              type: 'tool-proposeEvent',
              toolCallId: 't1',
              state: 'output-available',
              input: {},
              output: {},
            } as UIMessage['parts'][number],
          ],
        },
      ],
      body: { conversationId: 'c1' },
    })
    expect(prepared?.body).toEqual({
      conversationId: 'c1',
      messages: [{ role: 'user', content: 'hi' }],
    })
  })

  // #332, #274: the server keeps the history and accepts user turns only, so
  // the wire carries the newest (user) turn alone, never earlier assistant turns.
  it('sends only the newest turn on the wire, not the replayed history', () => {
    renderSurface()
    const prepared = capturedTransportOptions?.prepareSendMessagesRequest({
      messages: [
        { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'first' }] },
        { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'reply' }] },
        { id: 'm3', role: 'user', parts: [{ type: 'text', text: 'second' }] },
      ],
      body: { conversationId: 'c1' },
    })
    expect(prepared?.body).toEqual({
      conversationId: 'c1',
      messages: [{ role: 'user', content: 'second' }],
    })
  })

  // #334, #353: the route stores a Retry's resent user turn only once, so the
  // wire says which kind of send this is.
  it.each(['submit-message', 'regenerate-message'] as const)(
    'sends the %s trigger on the wire',
    (trigger) => {
      renderSurface()
      const prepared = capturedTransportOptions?.prepareSendMessagesRequest({
        messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        body: { conversationId: 'c1' },
        trigger,
      })
      expect(prepared?.body).toEqual({
        conversationId: 'c1',
        messages: [{ role: 'user', content: 'hi' }],
        trigger,
      })
    },
  )

  // #885: each turn's id is a uuid the route stores it under, so a Retry
  // (which resends the same turn) is told apart from an identical new question.
  it('gives every message a fresh uuid', () => {
    renderSurface()
    const first = capturedGenerateId?.()
    const second = capturedGenerateId?.()
    expect(first).toMatch(UUID_PATTERN)
    expect(second).toMatch(UUID_PATTERN)
    expect(first).not.toBe(second)
  })

  it.each(['submit-message', 'regenerate-message'] as const)(
    'sends the turn’s uuid with its %s',
    (trigger) => {
      renderSurface()
      const id = crypto.randomUUID()
      const prepared = capturedTransportOptions?.prepareSendMessagesRequest({
        messages: [{ id, role: 'user', parts: [{ type: 'text', text: 'yes' }] }],
        body: { conversationId: 'c1' },
        trigger,
      })
      expect(prepared?.body).toEqual({
        conversationId: 'c1',
        messages: [{ role: 'user', content: 'yes', id }],
        trigger,
      })
    },
  )

  it('sends the trimmed input with the existing conversation id', async () => {
    renderSurface()
    fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'Plan my week' } })
    fireEvent.submit(screen.getByTestId('surface-form'))
    await waitFor(() =>
      expect(sendMessageMock).toHaveBeenCalledWith(
        { text: 'Plan my week' },
        { body: { conversationId: 'c1' } },
      ),
    )
  })

  it('appends a card-driven transcript line as a user turn via sendMessage', () => {
    renderSurface()
    act(() =>
      capturedAppend?.({ role: 'user', content: '[CONFIRMED] Standup — 2026-06-02 09:00–10:00' }),
    )
    expect(sendMessageMock).toHaveBeenCalledWith({
      text: '[CONFIRMED] Standup — 2026-06-02 09:00–10:00',
    })
  })

  it('does not send when the input is only whitespace', async () => {
    renderSurface()
    fireEvent.change(screen.getByLabelText('chat input'), { target: { value: '   ' } })
    await act(async () => {
      await capturedPanelSubmit?.()
    })
    expect(sendMessageMock).not.toHaveBeenCalled()
  })

  it('lazily creates a conversation before the first send when none exists', async () => {
    const onEnsureConversation = vi.fn().mockResolvedValue({ id: 'new-id' })
    renderSurface({ conversation: null, onEnsureConversation })
    fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'hi there' } })
    fireEvent.submit(screen.getByTestId('surface-form'))
    await waitFor(() => expect(onEnsureConversation).toHaveBeenCalledTimes(1))
    expect(sendMessageMock).toHaveBeenCalledWith(
      { text: 'hi there' },
      { body: { conversationId: 'new-id' } },
    )
  })

  describe('one send at a time', () => {
    interface Deferred {
      readonly promise: Promise<{ id: string }>
      readonly resolve: (value: { id: string }) => void
      readonly reject: (reason: Error) => void
    }

    function deferred(): Deferred {
      let resolve!: (value: { id: string }) => void
      let reject!: (reason: Error) => void
      const promise = new Promise<{ id: string }>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    function type(text: string): void {
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: text } })
    }

    // The panel hands back the surface's submit, whose promise the form ignores.
    function submitNow(): Promise<void> {
      return Promise.resolve(capturedPanelSubmit?.())
    }

    it('creates and sends once when the same submit fires twice during the create', async () => {
      const create = deferred()
      const onEnsureConversation = vi.fn(() => create.promise)
      renderSurface({ conversation: null, onEnsureConversation })
      type('hello')
      // Two presses inside one frame: both handlers still see the typed text.
      const press = capturedPanelSubmit
      await act(async () => {
        void press?.()
        void press?.()
        create.resolve({ id: 'new-id' })
        await create.promise
      })
      expect(onEnsureConversation).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).toHaveBeenCalledWith(
        { text: 'hello' },
        { body: { conversationId: 'new-id' } },
      )
    })

    it('ignores a message typed and submitted while the create is still in flight', async () => {
      const create = deferred()
      const onEnsureConversation = vi.fn(() => create.promise)
      renderSurface({ conversation: null, onEnsureConversation })
      type('hello')
      fireEvent.submit(screen.getByTestId('surface-form'))
      type('again')
      fireEvent.submit(screen.getByTestId('surface-form'))
      await act(async () => {
        create.resolve({ id: 'new-id' })
        await create.promise
      })
      expect(onEnsureConversation).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).toHaveBeenCalledWith(
        { text: 'hello' },
        { body: { conversationId: 'new-id' } },
      )
      // What was typed meanwhile is still there to send next.
      expect(screen.getByLabelText('chat input')).toHaveValue('again')
    })

    it('clears the composer and reads as loading before the create returns', async () => {
      const create = deferred()
      renderSurface({ conversation: null, onEnsureConversation: () => create.promise })
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'false')
      type('hello')
      fireEvent.submit(screen.getByTestId('surface-form'))
      expect(screen.getByLabelText('chat input')).toHaveValue('')
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'true')
      expect(sendMessageMock).not.toHaveBeenCalled()
      await act(async () => {
        create.resolve({ id: 'new-id' })
        await create.promise
      })
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'false')
    })

    // #266: the panel drops the submit's promise, so a failed create is handled
    // here (no unhandled rejection) and said at the composer.
    it('puts the text back when the create fails, says so, and a retry sends it once', async () => {
      const failure = new Error('create failed')
      const onEnsureConversation = vi
        .fn<() => Promise<{ id: string }>>()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({ id: 'new-id' })
      renderSurface({ conversation: null, onEnsureConversation })
      type('  hello  ')
      await act(async () => {
        await expect(submitNow()).resolves.toBeUndefined()
      })
      // Handled, so reported rather than lost.
      expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure)
      expect(screen.getByTestId('composer-error')).toHaveTextContent(START_FAILED)
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('  hello  ')
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'false')

      await act(async () => {
        await submitNow()
      })
      expect(screen.queryByTestId('composer-error')).not.toBeInTheDocument()
      expect(onEnsureConversation).toHaveBeenCalledTimes(2)
      expect(sendMessageMock).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).toHaveBeenCalledWith(
        { text: 'hello' },
        { body: { conversationId: 'new-id' } },
      )
    })

    it('puts the text back and shows the signed-out notice when the session has ended', async () => {
      const onEnsureConversation = vi
        .fn<() => Promise<{ id: string }>>()
        .mockRejectedValueOnce(SIGNED_OUT)
      renderSurface({ conversation: null, onEnsureConversation })
      type('hello')
      await act(async () => {
        await expect(submitNow()).resolves.toBeUndefined()
      })
      expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT)
      // Signed out is no fault to report, and a Try again would be refused again.
      expect(reportErrorMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('composer-error')).not.toBeInTheDocument()
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('hello')
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'false')
    })

    it('keeps both the message and what was typed during a create that then fails', async () => {
      const create = deferred()
      renderSurface({ conversation: null, onEnsureConversation: () => create.promise })
      type('hello')
      let pending: Promise<unknown> | undefined
      act(() => {
        pending = submitNow()
      })
      type('newer')
      await act(async () => {
        create.reject(new Error('create failed'))
        await pending
      })
      expect(screen.getByLabelText('chat input')).toHaveValue('hello\nnewer')
      expect(screen.getByTestId('composer-error')).toHaveTextContent(START_FAILED)
    })

    it('ignores a submit while a reply is still streaming, keeping the text', async () => {
      useChatStatus = 'streaming'
      renderSurface()
      type('one more thing')
      await act(async () => {
        await submitNow()
      })
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('one more thing')
    })

    it('sends the next message once the first has gone', async () => {
      renderSurface()
      type('first')
      await act(async () => {
        await submitNow()
      })
      type('second')
      await act(async () => {
        await submitNow()
      })
      expect(sendMessageMock).toHaveBeenCalledTimes(2)
      expect(sendMessageMock).toHaveBeenLastCalledWith(
        { text: 'second' },
        { body: { conversationId: 'c1' } },
      )
    })

    it('reports a send that threw, and lets the next message through', async () => {
      const failure = new Error('send failed')
      sendMessageMock.mockRejectedValueOnce(failure)
      renderSurface()
      type('first')
      await act(async () => {
        await expect(submitNow()).resolves.toBeUndefined()
      })
      expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure)
      type('second')
      await act(async () => {
        await submitNow()
      })
      expect(sendMessageMock).toHaveBeenCalledTimes(2)
    })

    it('shows the shared notice, not a report, when a send fails on an ended session', async () => {
      sendMessageMock.mockRejectedValueOnce(SIGNED_OUT)
      renderSurface()
      type('first')
      await act(async () => {
        await expect(submitNow()).resolves.toBeUndefined()
      })
      expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT)
      expect(reportErrorMock).not.toHaveBeenCalled()
    })

    it('reports a card line whose send threw instead of leaving it unhandled', async () => {
      const failure = new Error('send failed')
      sendMessageMock.mockRejectedValueOnce(failure)
      renderSurface()
      await act(async () => capturedAppend?.({ role: 'user', content: '[CONFIRMED] Gym' }))
      expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure)
    })

    it('reports a Retry that threw instead of leaving it unhandled', async () => {
      const failure = new Error('retry failed')
      regenerateMock.mockRejectedValueOnce(failure)
      useChatError = new Error('boom')
      renderSurface()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      })
      expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure)
    })
  })

  it('dispatches token-balance-changed on finish and refreshes balance', async () => {
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    renderSurface()
    await act(async () => {
      await capturedOnFinish?.({ messages: [], finishReason: 'stop' })
    })
    expect(getTokenBalanceActionMock).toHaveBeenCalled()
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'token-balance-changed' }),
    )
    dispatchSpy.mockRestore()
  })

  it('swallows a failed balance refresh on finish', async () => {
    getTokenBalanceActionMock.mockRejectedValueOnce(new Error('offline'))
    renderSurface()
    await act(async () => {
      await capturedOnFinish?.({ messages: [], finishReason: 'stop' })
    })
    expect(getTokenBalanceActionMock).toHaveBeenCalled()
  })

  it('shows the signed-out notice when the balance refresh finds the session ended', async () => {
    getTokenBalanceActionMock.mockRejectedValueOnce(SIGNED_OUT)
    renderSurface()
    await act(async () => {
      await capturedOnFinish?.({ messages: [], finishReason: 'stop' })
    })
    expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT)
  })

  describe('zero balance', () => {
    it('replaces the input with a "Get tokens" CTA when balance is below one', () => {
      renderSurface({ initialTokenBalance: 0 })
      const link = screen.getByRole('link', { name: /get tokens/i })
      expect(link).toHaveAttribute('href', '/tokens')
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('describes the assistant value in the CTA', () => {
      renderSurface({ initialTokenBalance: 0 })
      expect(screen.getByText(/plans your schedule/i)).toBeInTheDocument()
      expect(screen.getByText(/out of tokens/i)).toBeInTheDocument()
    })

    // The popup's panel is rounded and does not clip: a fill would square it off.
    it('lets the surface behind the CTA show through', () => {
      renderSurface({ initialTokenBalance: 0 })
      const cta = screen.getByText(/out of tokens/i).parentElement as HTMLElement
      expect(cta.className).not.toMatch(/\bbg-/)
    })

    it('keeps the input when balance is at least one', () => {
      renderSurface({ initialTokenBalance: 1 })
      expect(screen.getByRole('textbox')).toBeInTheDocument()
    })

    it('offers the top-up and names no deal (cybond-specs#21)', () => {
      renderSurface({ initialTokenBalance: 0 })
      const cta = screen.getByText(/out of tokens/i).parentElement!
      expect(within(cta).getByRole('link', { name: 'Get tokens' })).toHaveAttribute(
        'href',
        '/tokens',
      )
      expect(cta).not.toHaveTextContent(/free tokens/i)
    })
  })

  describe('error passthrough', () => {
    it('renders the useChat error message through the panel', () => {
      useChatError = new Error('boom')
      renderSurface()
      expect(screen.getByTestId('panel-error-message')).toHaveTextContent('boom')
    })

    it('wires panel retry to useChat regenerate', () => {
      useChatError = new Error('boom')
      renderSurface()
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledTimes(1)
    })
  })

  // A model refusal (Anthropic stop_reason 'refusal') ends the stream normally:
  // useChat reports no error, only finishReason 'content-filter', and the reply
  // is often empty. The surface must not leave the person with silence.
  describe('refused reply', () => {
    const asked = uiMessage('u1', 'user', 'Help me with this')

    function rerenderSurface(view: ReturnType<typeof render>): void {
      view.rerender(
        <ChatSurface
          conversation={existingConversation}
          initialMessages={initialMessages}
          initialTokenBalance={50}
        />,
      )
    }

    async function finish(
      messages: UIMessage[],
      finishReason: FinishOptions['finishReason'],
    ): Promise<void> {
      await act(async () => {
        await capturedOnFinish?.({ messages, finishReason })
      })
    }

    it('shows the error row when a reply is refused with no text', async () => {
      useChatMessages = [asked]
      renderSurface()
      await finish([asked], 'content-filter')
      expect(screen.getByTestId('panel-error')).toBeInTheDocument()
      // The text of an error the route streams: the panel offers Retry for it,
      // as the refused turn has ended (#48 review).
      expect(screen.getByTestId('panel-error-message')).toHaveTextContent(CHAT_STREAM_ERROR_MESSAGE)
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledTimes(1)
    })

    it('removes the partial reply from the screen when a reply is refused part way', async () => {
      const partial = uiMessage('a1', 'assistant', 'Sure, first')
      useChatMessages = [asked, partial]
      setMessagesMock.mockImplementation((next: UIMessage[]) => {
        useChatMessages = next
      })
      const view = renderSurface()
      await finish([asked, partial], 'content-filter')
      expect(setMessagesMock).toHaveBeenCalledWith([asked])
      rerenderSurface(view)
      expect(screen.queryByText('Sure, first')).not.toBeInTheDocument()
      expect(screen.getByTestId('panel-error')).toBeInTheDocument()
    })

    it('retries the same user turn after a partial refusal without a second user bubble', async () => {
      const partial = uiMessage('a1', 'assistant', 'Sure, first')
      useChatMessages = [asked, partial]
      setMessagesMock.mockImplementation((next: UIMessage[]) => {
        useChatMessages = next
      })
      const view = renderSurface()
      await finish([asked, partial], 'content-filter')
      rerenderSurface(view)
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(useChatMessages.filter((m) => m.role === 'user')).toHaveLength(1)
    })

    it('shows no refused row when a refusal leaves no message at all', async () => {
      useChatMessages = []
      renderSurface()
      await finish([], 'content-filter')
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    it('leaves the messages alone when a refused reply is empty', async () => {
      useChatMessages = [asked]
      renderSurface()
      await finish([asked], 'content-filter')
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByTestId('panel-error')).toBeInTheDocument()
    })

    it('shows no error row for a reply that finishes normally', async () => {
      const reply = uiMessage('a1', 'assistant', 'Done')
      useChatMessages = [asked, reply]
      renderSurface()
      await finish([asked, reply], 'stop')
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    it('clears the error row once a newer message follows the refusal', async () => {
      useChatMessages = [asked]
      const view = renderSurface()
      await finish([asked], 'content-filter')
      useChatMessages = [asked, uiMessage('u2', 'user', 'Something else then')]
      rerenderSurface(view)
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    it('gives way to the loading state while a retry is running', async () => {
      useChatMessages = [asked]
      const view = renderSurface()
      await finish([asked], 'content-filter')
      useChatStatus = 'submitted'
      rerenderSurface(view)
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    it('clears the error row when the retry then finishes normally', async () => {
      useChatMessages = [asked]
      const view = renderSurface()
      await finish([asked], 'content-filter')
      const reply = uiMessage('a1', 'assistant', 'Here you go')
      useChatMessages = [asked, reply]
      rerenderSurface(view)
      await finish([asked, reply], 'stop')
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })
  })

  // #335: a provider error mid-stream. useChat reports the error (status
  // 'error') and calls onFinish with isError, the partial reply still in the
  // list. The server stores none of it and charges nothing, so the surface
  // drops it too and Retry resends the same user turn.
  describe('failed reply', () => {
    const asked = uiMessage('u1', 'user', 'Help me with this')
    const partial = uiMessage('a1', 'assistant', 'Sure, first')

    async function failPartWay(): Promise<ReturnType<typeof render>> {
      useChatMessages = [asked, partial]
      setMessagesMock.mockImplementation((next: UIMessage[]) => {
        useChatMessages = next
      })
      const view = renderSurface()
      useChatError = new Error("Cy couldn't respond.")
      useChatStatus = 'error'
      await act(async () => {
        await capturedOnFinish?.({
          messages: [asked, partial],
          finishReason: undefined,
          isError: true,
        })
      })
      view.rerender(
        <ChatSurface
          conversation={existingConversation}
          initialMessages={initialMessages}
          initialTokenBalance={50}
        />,
      )
      return view
    }

    it('removes the partial reply from the screen', async () => {
      await failPartWay()
      expect(setMessagesMock).toHaveBeenCalledWith([asked])
      expect(screen.queryByText('Sure, first')).not.toBeInTheDocument()
    })

    it('shows the error row with Retry', async () => {
      await failPartWay()
      expect(screen.getByTestId('panel-error')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'panel-retry' })).toBeInTheDocument()
    })

    it('retries the same user turn without a second user bubble', async () => {
      await failPartWay()
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledTimes(1)
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(useChatMessages.filter((m) => m.role === 'user')).toHaveLength(1)
    })

    it('leaves the messages alone when the error came before any reply', async () => {
      useChatMessages = [asked]
      renderSurface()
      await act(async () => {
        await capturedOnFinish?.({ messages: [asked], finishReason: undefined, isError: true })
      })
      expect(setMessagesMock).not.toHaveBeenCalled()
    })
  })

  // #48 review: a 409 means the route stored nothing (another turn of the
  // user's is in flight). The send's own user turn leaves the screen and its
  // text goes back in the composer, ready to send once that turn ends.
  describe('what a failed send hands back (#48)', () => {
    const earlier = uiMessage('u0', 'user', 'Earlier question')
    const conflict = (): APICallError =>
      new APICallError({
        message: 'turn_in_flight',
        url: '/api/chat',
        requestBodyValues: undefined,
        statusCode: 409,
        responseBody: '{"error":"turn_in_flight","here":false}',
      })

    function type(text: string): void {
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: text } })
    }

    async function send(text: string): Promise<void> {
      type(text)
      await act(async () => {
        await capturedPanelSubmit?.()
      })
    }

    function refuse(error: Error = conflict()): void {
      act(() => capturedOnError?.(error))
    }

    // The updater the surface handed setMessages, run against `messages`.
    function keptAfter(messages: UIMessage[]): UIMessage[] {
      const update = setMessagesMock.mock.calls.at(-1)![0] as (m: UIMessage[]) => UIMessage[]
      return update(messages)
    }

    it('hands the text back and drops the unsent user turn', async () => {
      renderSurface()
      await send('Plan my Friday')
      expect(screen.getByLabelText('chat input')).toHaveValue('')
      refuse()
      expect(screen.getByLabelText('chat input')).toHaveValue('Plan my Friday')
      const unsent = uiMessage('u1', 'user', 'Plan my Friday')
      expect(keptAfter([earlier, unsent])).toEqual([earlier])
      // An updater that finds no user turn on the end leaves the list alone.
      const reply = uiMessage('a0', 'assistant', 'Earlier answer')
      expect(keptAfter([earlier, reply])).toEqual([earlier, reply])
    })

    it('puts the text before what was typed after the send', async () => {
      renderSurface()
      await send('Plan my Friday')
      type('Something newer')
      refuse()
      expect(screen.getByLabelText('chat input')).toHaveValue('Plan my Friday\nSomething newer')
    })

    // The two texts together can be longer than one message may be.
    it('sends no message over the limit, and keeps its text', async () => {
      const long = 'x'.repeat(MAX_CHAT_MESSAGE_LENGTH)
      renderSurface()
      await send(long)
      type('y')
      refuse()
      sendMessageMock.mockClear()
      await act(async () => {
        await capturedPanelSubmit?.()
      })
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue(`${long}\ny`)
    })

    it('drops a card line, and puts nothing of it in the composer', async () => {
      renderSurface()
      act(() => capturedAppend?.({ role: 'user', content: '[CONFIRMED] Gym' }))
      refuse()
      expect(setMessagesMock).toHaveBeenCalledTimes(1)
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })

    // A Retry resends a user turn the route already stored: it stays.
    it('leaves a Retry alone: its user turn is stored', async () => {
      useChatError = new Error(CHAT_STREAM_ERROR_MESSAGE)
      renderSurface()
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledExactlyOnceWith()
      refuse()
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })

    // The browser cannot tell a POST that never left from one whose answer
    // was lost: the user turn stays (it may be stored) and the error row
    // offers a reload, but the typed text is not lost either way.
    it('hands the text back after a lost connection, and keeps the user turn', async () => {
      renderSurface()
      await send('Plan my Friday')
      refuse(new TypeError('Failed to fetch'))
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('Plan my Friday')
    })

    it('puts it before what was typed after the send when the connection is lost', async () => {
      renderSurface()
      await send('Plan my Friday')
      type('Something newer')
      refuse(new TypeError('Failed to fetch'))
      expect(screen.getByLabelText('chat input')).toHaveValue('Plan my Friday\nSomething newer')
    })

    // Once the reply streams, the route has the turn: the text stays out.
    it('hands nothing back once the reply was streaming', async () => {
      const view = renderSurface()
      await send('Plan my Friday')
      useChatStatus = 'streaming'
      view.rerender(
        <ChatSurface
          conversation={existingConversation}
          initialMessages={initialMessages}
          initialTokenBalance={50}
        />,
      )
      refuse(new TypeError('network error'))
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })

    it.each([
      ['an error the route streamed', new Error(CHAT_STREAM_ERROR_MESSAGE)],
      [
        'an HTTP failure',
        new APICallError({
          message: 'Bad Gateway',
          url: '/api/chat',
          requestBodyValues: undefined,
          statusCode: 502,
        }),
      ],
    ])('leaves %s to the error row, which offers Retry', async (_, error) => {
      renderSurface()
      await send('Plan my Friday')
      refuse(error)
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })

    it('puts nothing of a card line in the composer after a lost connection', async () => {
      renderSurface()
      act(() => capturedAppend?.({ role: 'user', content: '[CONFIRMED] Gym' }))
      refuse(new TypeError('Failed to fetch'))
      expect(setMessagesMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })

    it('answers one refusal once', async () => {
      renderSurface()
      await send('Plan my Friday')
      refuse()
      type('')
      refuse()
      expect(setMessagesMock).toHaveBeenCalledTimes(1)
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })
  })

  // #883: a reload from the error row ("Reload to see the reply" after a 409,
  // or a lost connection) would drop the text the failed send handed back to
  // the composer. It is kept for this conversation and given back after it.
  describe('the composer text across a reload (#883)', () => {
    let reload: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    })
    afterEach(() => {
      reload.mockRestore()
      window.sessionStorage.clear()
    })

    it("keeps the composer's text for this conversation, then reloads", () => {
      renderSurface()
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'And on Friday?' } })
      fireEvent.click(screen.getByRole('button', { name: 'panel-reload' }))
      expect(reload).toHaveBeenCalledTimes(1)
      expect(takeComposerDraft(existingConversation.id)).toBe('And on Friday?')
    })

    it('a chat not yet created keeps nothing, and still reloads', () => {
      renderSurface({ conversation: null, onEnsureConversation: vi.fn() })
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'And on Friday?' } })
      fireEvent.click(screen.getByRole('button', { name: 'panel-reload' }))
      expect(reload).toHaveBeenCalledTimes(1)
      expect(window.sessionStorage.length).toBe(0)
    })

    it('the reloaded page gives the kept text back to the composer, once', () => {
      saveComposerDraft(existingConversation.id, 'And on Friday?')
      renderSurface({ prefill: 'Reschedule my afternoon' })
      expect(screen.getByLabelText('chat input')).toHaveValue(
        'And on Friday?\nReschedule my afternoon',
      )
      expect(takeComposerDraft(existingConversation.id)).toBeNull()
    })
  })

  describe('prefill', () => {
    it('seeds the input with the prefill when the input is empty', () => {
      renderSurface({ prefill: 'Reschedule my afternoon' })
      expect(screen.getByLabelText('chat input')).toHaveValue('Reschedule my afternoon')
    })

    it('does not overwrite input the user has already typed', () => {
      const { rerender } = renderSurface()
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'already typing' } })
      rerender(
        <ChatSurface
          conversation={existingConversation}
          initialMessages={initialMessages}
          initialTokenBalance={50}
          prefill="Reschedule my afternoon"
        />,
      )
      expect(screen.getByLabelText('chat input')).toHaveValue('already typing')
    })

    it('does nothing when no prefill is provided', () => {
      renderSurface()
      expect(screen.getByLabelText('chat input')).toHaveValue('')
    })
  })

  describe('starter prompts', () => {
    const NEW_CHAT = { conversation: null, initialMessages: [] } as const

    it('asks the panel for them when the host does', () => {
      renderSurface({ ...NEW_CHAT, showStarters: true })
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-starters', 'true')
    })

    it('leaves them out unless the host asks, so /chat keeps its look', () => {
      renderSurface(NEW_CHAT)
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-starters', 'false')
    })

    it('leaves them out when the panel was opened with a prefill', () => {
      renderSurface({ ...NEW_CHAT, showStarters: true, prefill: 'Move my afternoon' })
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-starters', 'false')
    })
  })

  describe('auto title', () => {
    it('sets the title when the conversation title is null and there are 2+ messages', async () => {
      useChatMessages = [
        uiMessage('1', 'user', 'Tell me about scheduling'),
        uiMessage('2', 'assistant', 'Sure!'),
      ]
      renderSurface({ conversation: { id: 'c1', title: null } })
      await vi.waitFor(() => {
        expect(setConversationTitleMock).toHaveBeenCalledWith('c1', 'Tell me about scheduling')
      })
    })

    it('reports the generated title so the host header can show it at once', async () => {
      useChatMessages = [
        uiMessage('1', 'user', 'Tell me about scheduling'),
        uiMessage('2', 'assistant', 'Sure!'),
      ]
      const onTitleGenerated = vi.fn()
      renderSurface({ conversation: { id: 'c1', title: null }, onTitleGenerated })
      await vi.waitFor(() => {
        expect(onTitleGenerated).toHaveBeenCalledWith('Tell me about scheduling')
      })
    })

    it('reports no title when the conversation already has one', () => {
      useChatMessages = [
        uiMessage('1', 'user', 'Tell me about scheduling'),
        uiMessage('2', 'assistant', 'Sure!'),
      ]
      const onTitleGenerated = vi.fn()
      renderSurface({ onTitleGenerated })
      expect(onTitleGenerated).not.toHaveBeenCalled()
    })

    it('does not set the title when the conversation already has one', () => {
      useChatMessages = [
        uiMessage('1', 'user', 'Tell me about scheduling'),
        uiMessage('2', 'assistant', 'Sure!'),
      ]
      renderSurface()
      expect(setConversationTitleMock).not.toHaveBeenCalled()
    })

    it('does not set the title when there is no conversation', () => {
      useChatMessages = [
        uiMessage('1', 'user', 'Tell me about scheduling'),
        uiMessage('2', 'assistant', 'Sure!'),
      ]
      renderSurface({ conversation: null })
      expect(setConversationTitleMock).not.toHaveBeenCalled()
    })

    it('does not set the title when there is no user message', () => {
      useChatMessages = [
        uiMessage('1', 'assistant', 'Hello'),
        uiMessage('2', 'assistant', 'Anyone?'),
      ]
      renderSurface({ conversation: { id: 'c1', title: null } })
      expect(setConversationTitleMock).not.toHaveBeenCalled()
    })

    it('does not set the title with fewer than 2 messages', () => {
      useChatMessages = [uiMessage('1', 'user', 'Only one')]
      renderSurface({ conversation: { id: 'c1', title: null } })
      expect(setConversationTitleMock).not.toHaveBeenCalled()
    })

    // #48: the title action revalidates, and a revalidating action answered by
    // a newer deploy makes Next reload the page, which cut the reply off. So
    // it waits until the reply is done.
    it.each(['submitted', 'streaming'] as const)(
      'waits while the reply is %s, then sets the title once it is done (#48)',
      async (status) => {
        useChatMessages = [
          uiMessage('1', 'user', 'Tell me about scheduling'),
          uiMessage('2', 'assistant', 'Sure!'),
        ]
        useChatStatus = status
        const onTitleGenerated = vi.fn()
        const untitled = { id: 'c1', title: null }
        const view = renderSurface({ conversation: untitled, onTitleGenerated })
        await act(async () => {})
        expect(setConversationTitleMock).not.toHaveBeenCalled()
        expect(onTitleGenerated).not.toHaveBeenCalled()
        useChatStatus = 'ready'
        view.rerender(
          <ChatSurface
            conversation={untitled}
            initialMessages={initialMessages}
            initialTokenBalance={50}
            onTitleGenerated={onTitleGenerated}
          />,
        )
        await vi.waitFor(() => {
          expect(setConversationTitleMock).toHaveBeenCalledWith('c1', 'Tell me about scheduling')
        })
        expect(setConversationTitleMock).toHaveBeenCalledTimes(1)
      },
    )
  })

  // #48: the page was reloaded while Cy was replying; the server is still
  // generating the reply and stores it when done.
  describe('a reply still being generated (#48)', () => {
    const reply: ConversationMessage[] = [
      ...initialMessages,
      { id: 'reply-1', role: 'assistant', content: 'Here is your week.' },
    ]
    const surface = (
      awaitingReply: boolean,
      messages: readonly ConversationMessage[] = initialMessages,
      balance = 50,
    ): React.JSX.Element => (
      <ChatSurface
        conversation={existingConversation}
        initialMessages={messages}
        initialTokenBalance={balance}
        awaitingReply={awaitingReply}
      />
    )

    it('shows Cy still replying, as loading', () => {
      render(surface(true))
      const form = screen.getByTestId('surface-form')
      expect(form).toHaveAttribute('data-loading', 'true')
      expect(form).toHaveAttribute('data-loading-note', 'Cy is still replying…')
    })

    it('a reply this page is streaming carries no such note', () => {
      useChatStatus = 'streaming'
      render(surface(false))
      const form = screen.getByTestId('surface-form')
      expect(form).toHaveAttribute('data-loading', 'true')
      expect(form).toHaveAttribute('data-loading-note', '')
    })

    it('sends nothing while waiting, so no second paid turn starts', async () => {
      render(surface(true))
      fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'Hello?' } })
      await act(async () => capturedPanelSubmit?.())
      expect(sendMessageMock).not.toHaveBeenCalled()
      expect(screen.getByLabelText('chat input')).toHaveValue('Hello?')
    })

    it('picks the stored reply up when it lands', async () => {
      const view = render(surface(true))
      expect(setMessagesMock).not.toHaveBeenCalled()
      view.rerender(surface(false, reply))
      await vi.waitFor(() => expect(setMessagesMock).toHaveBeenCalledTimes(1))
      expect(setMessagesMock.mock.calls[0]![0]).toEqual([
        uiMessage('seed-1', 'user', 'Previously said'),
        uiMessage('reply-1', 'assistant', 'Here is your week.'),
      ])
      expect(screen.getByTestId('surface-form')).toHaveAttribute('data-loading', 'false')
    })

    // #48 review: the landed reply was charged at the server, and the page
    // re-read brought the new balance; the composer and the token chip follow.
    it('takes the re-read balance when the reply lands, and tells the token chip', async () => {
      const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
      try {
        const view = render(surface(true, initialMessages, 5))
        expect(dispatchSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'token-balance-changed' }),
        )
        view.rerender(surface(false, reply, 0))
        await vi.waitFor(() =>
          expect(screen.getByRole('link', { name: /get tokens/i })).toBeInTheDocument(),
        )
        expect(dispatchSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'token-balance-changed' }),
        )
        expect(getTokenBalanceActionMock).not.toHaveBeenCalled()
      } finally {
        dispatchSpy.mockRestore()
      }
    })

    it('never replaces the messages when nothing was awaited', async () => {
      const view = render(surface(false))
      view.rerender(surface(false, reply))
      await act(async () => {})
      expect(setMessagesMock).not.toHaveBeenCalled()
    })

    // #883: a refused or failed turn stores no reply, so the history it ends
    // with still ends on the user's question. That gets the error row with
    // Retry, as a turn that ended so on this page does, not a bare question.
    it('a turn that ended with no reply gets the error row with Retry', async () => {
      useChatMessages = [uiMessage('seed-1', 'user', 'Previously said')]
      const view = render(surface(true))
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
      view.rerender(surface(false, initialMessages))
      await vi.waitFor(() => expect(screen.getByTestId('panel-error')).toBeInTheDocument())
      expect(screen.getByTestId('panel-error-message')).toHaveTextContent(CHAT_STREAM_ERROR_MESSAGE)
      fireEvent.click(screen.getByRole('button', { name: 'panel-retry' }))
      expect(regenerateMock).toHaveBeenCalledTimes(1)
    })

    // cybond-specs#52: a card line that only records (a confirmed write, a
    // denial with no reason, named or bare) gets no reply by design, so a
    // history ending on one is a turn that ended as it should, never the error row.
    it.each([
      '[CONFIRMED] Standup — 2027-01-05 09:00–10:00',
      '[DENY] Standup — 2027-01-05 09:00–10:00',
      '[DENY]',
    ])('a turn that ended on the recorded line %j gets no error row', async (line) => {
      const recorded: ConversationMessage[] = [{ id: 'line-1', role: 'user', content: line }]
      useChatMessages = [uiMessage('line-1', 'user', line)]
      const view = render(surface(true))
      view.rerender(surface(false, recorded))
      await vi.waitFor(() => expect(setMessagesMock).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    // #894 ruling: a turn its deadline cut short stores a cut-off marker. It is
    // replayed as an assistant message with no parts and cut-off metadata (the
    // panel shows it as "Cy was cut off" with Retry), never as the error row,
    // and Retry's regenerate drops it as the trailing assistant message.
    it('a turn its deadline cut short lands as its cut-off row, not the error row', async () => {
      const cut: ConversationMessage[] = [
        ...initialMessages,
        { id: 'cut-1', role: 'cut_off', content: '' },
      ]
      const view = render(surface(true))
      view.rerender(surface(false, cut))
      await vi.waitFor(() => expect(setMessagesMock).toHaveBeenCalledTimes(1))
      expect(setMessagesMock.mock.calls[0]![0]).toEqual([
        uiMessage('seed-1', 'user', 'Previously said'),
        { id: 'cut-1', role: 'assistant', parts: [], metadata: { cutOff: true } },
      ])
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })

    it('a reply that landed gets no error row', async () => {
      useChatMessages = [
        uiMessage('seed-1', 'user', 'Previously said'),
        uiMessage('reply-1', 'assistant', 'Here is your week.'),
      ]
      const view = render(surface(true))
      view.rerender(surface(false, reply))
      await vi.waitFor(() => expect(setMessagesMock).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId('panel-error')).not.toBeInTheDocument()
    })
  })

  it('passes schedule callbacks through to the panel', () => {
    const onScheduleUpdate = vi.fn()
    const onItemConfirmed = vi.fn()
    renderSurface({ onScheduleUpdate, onItemConfirmed })
    capturedOnScheduleUpdate?.('2026-06-02', [])
    capturedOnItemConfirmed?.('Run', 'habit')
    expect(onScheduleUpdate).toHaveBeenCalledWith('2026-06-02', [])
    expect(onItemConfirmed).toHaveBeenCalledWith('Run', 'habit')
  })

  it('passes the event-proposal callbacks through to the panel', () => {
    const onEventProposed = vi.fn()
    const onEventResolved = vi.fn()
    renderSurface({ onEventProposed, onEventResolved })
    const proposal = {
      toolCallId: 'call-1',
      title: 'Dentist',
      date: '2026-06-03',
      start: '14:00',
      end: '15:00',
    }
    capturedOnEventProposed?.(proposal)
    expect(onEventProposed).toHaveBeenCalledExactlyOnceWith(proposal)
    capturedOnEventResolved?.('call-1', 'denied')
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('call-1', 'denied', undefined)
  })

  it('forwards inlineDayPreview to the panel', () => {
    renderSurface({ inlineDayPreview: true })
    expect(capturedInlineDayPreview).toBe(true)
  })

  it('leaves inlineDayPreview undefined when not set', () => {
    renderSurface()
    expect(capturedInlineDayPreview).toBeUndefined()
  })

  it('forwards carriedProposals to the panel', () => {
    const carried = [
      { toolCallId: 'call-1', title: 'Dentist', date: '2026-06-03', start: '14:00', end: '15:00' },
    ]
    renderSurface({ carriedProposals: carried })
    expect(capturedCarriedProposals).toBe(carried)
  })

  it('leaves carriedProposals undefined when not set', () => {
    renderSurface()
    expect(capturedCarriedProposals).toBeUndefined()
  })

  // cybond-specs#50: a card pressed while a turn runs would POST into the
  // turn lock (409), so its line waits for the turn to end.
  describe('card lines during a turn', () => {
    const FIRST = '[CONFIRMED] Gym'
    const SECOND = '[CONFIRMED] Run'

    function surface(awaitingReply = false): React.JSX.Element {
      return (
        <ChatSurface
          conversation={existingConversation}
          initialMessages={initialMessages}
          initialTokenBalance={50}
          awaitingReply={awaitingReply}
        />
      )
    }

    function press(content: string): void {
      act(() => capturedAppend?.({ role: 'user', content }))
    }

    it.each(['submitted', 'streaming'] as const)('holds the line while %s', (status) => {
      useChatStatus = status
      const view = render(surface())
      press(FIRST)
      expect(sendMessageMock).not.toHaveBeenCalled()
      useChatStatus = 'ready'
      view.rerender(surface())
      expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: FIRST })
    })

    it('sends held lines one turn at a time, in order', async () => {
      useChatStatus = 'streaming'
      const view = render(surface())
      press(FIRST)
      press(SECOND)
      sendMessageMock.mockImplementationOnce(() => {
        useChatStatus = 'submitted'
        return Promise.resolve()
      })
      useChatStatus = 'ready'
      await act(async () => view.rerender(surface()))
      expect(sendMessageMock.mock.calls).toEqual([[{ text: FIRST }]])
      useChatStatus = 'ready'
      view.rerender(surface())
      expect(sendMessageMock.mock.calls).toEqual([[{ text: FIRST }], [{ text: SECOND }]])
    })

    it('holds the line while a reply from before a reload is still coming', () => {
      const view = render(surface(true))
      press(FIRST)
      expect(sendMessageMock).not.toHaveBeenCalled()
      view.rerender(surface(false))
      expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: FIRST })
    })

    it('keeps the line held behind a failed turn, so its Retry stays offered', () => {
      useChatStatus = 'streaming'
      const view = render(surface())
      press(FIRST)
      useChatStatus = 'error'
      useChatError = new Error(CHAT_STREAM_ERROR_MESSAGE)
      view.rerender(surface())
      expect(sendMessageMock).not.toHaveBeenCalled()
      useChatStatus = 'ready'
      useChatError = undefined
      view.rerender(surface())
      expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: FIRST })
    })

    it('keeps the line held behind a refused reply', async () => {
      useChatMessages = [uiMessage('u1', 'user', 'hi')]
      useChatStatus = 'streaming'
      const view = render(surface())
      press(FIRST)
      useChatStatus = 'ready'
      await act(async () => {
        const done = capturedOnFinish?.({
          messages: useChatMessages,
          finishReason: 'content-filter',
        })
        view.rerender(surface())
        await done
      })
      expect(screen.getByTestId('panel-error')).toBeInTheDocument()
      expect(sendMessageMock).not.toHaveBeenCalled()
    })

    it('sends at once when no turn is running, even beside an error row', () => {
      useChatStatus = 'error'
      useChatError = new Error(CHAT_STREAM_ERROR_MESSAGE)
      render(surface())
      press(FIRST)
      expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: FIRST })
    })
  })
})

describe('ChatSurface — says a reply has arrived', () => {
  const replied = 'Cy replied.'
  const waiting = 'Cy replied. Confirm or deny is waiting.'
  const proposal = {
    type: 'tool-proposeEvent',
    toolCallId: 't1',
    state: 'output-available',
    input: {},
    output: { title: 'Lunch swim', date: '2027-02-18', start: '12:00', end: '13:00' },
  } as UIMessage['parts'][number]

  function announced(): string {
    return screen
      .queryAllByRole('status')
      .map((node) => node.textContent)
      .join('')
  }

  async function finish(options: FinishOptions): Promise<void> {
    await act(async () => {
      await capturedOnFinish?.(options)
    })
  }

  beforeEach(() => {
    useChatMessages = []
    useChatError = undefined
    useChatStatus = 'ready'
  })

  it('says nothing about the messages a chat opens with', () => {
    useChatMessages = [uiMessage('a1', 'assistant', 'Earlier answer')]
    renderSurface()
    expect(announced()).not.toContain(replied)
  })

  it('says once that the reply arrived, and drops it at the next send', async () => {
    renderSurface()
    await finish({ messages: [uiMessage('a1', 'assistant', 'Here')], finishReason: 'stop' })
    expect(announced()).toBe(replied)
    fireEvent.change(screen.getByLabelText('chat input'), { target: { value: 'More' } })
    await act(async () => {
      await capturedPanelSubmit?.()
    })
    expect(announced()).not.toContain(replied)
  })

  it('says that a card waits for Confirm or Deny', async () => {
    renderSurface()
    await finish({
      messages: [{ id: 'a1', role: 'assistant', parts: [proposal] }],
      finishReason: 'stop',
    })
    expect(announced()).toBe(waiting)
  })

  it('says nothing for a failed or refused reply', async () => {
    renderSurface()
    const messages = [uiMessage('a1', 'assistant', 'Half')]
    await finish({ messages, isError: true })
    await finish({ messages, finishReason: 'content-filter' })
    expect(announced()).not.toContain(replied)
  })

  it('says the reply arrived when the page waited for it', () => {
    const stored: ConversationMessage[] = [{ id: 'u1', role: 'user', content: 'Plan' }]
    const view = renderSurface({ initialMessages: stored, awaitingReply: true })
    view.rerender(
      <ChatSurface
        conversation={existingConversation}
        initialMessages={[...stored, { id: 'a1', role: 'assistant', content: 'Done' }]}
        initialTokenBalance={50}
        awaitingReply={false}
      />,
    )
    expect(announced()).toContain(replied)
  })

  it.each([
    ['open', undefined, waiting],
    ['already confirmed', 'confirmed' as const, replied],
  ])('says whether an %s card waits when the page waited for the reply', (_, outcome, note) => {
    forgetOpenCards()
    const stored: ConversationMessage[] = [{ id: 'u1', role: 'user', content: 'Plan' }]
    const card: CarriedProposal = {
      toolCallId: 't1',
      title: 'Lunch swim',
      date: '2027-02-18',
      start: '12:00',
      end: '13:00',
      questionId: 'u1',
      unfinished: true,
      ...(outcome && { outcome }),
    }
    const draw = (awaitingReply: boolean, messages = stored): React.JSX.Element => (
      <ChatSurface
        conversation={existingConversation}
        initialMessages={messages}
        initialTokenBalance={50}
        awaitingReply={awaitingReply}
        carriedProposals={[card]}
      />
    )
    const view = render(draw(true))
    view.rerender(draw(false, [...stored, { id: 'a1', role: 'assistant', content: 'Done' }]))
    expect(announced()).toBe(note)
  })
})
