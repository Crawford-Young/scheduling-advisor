import { isValidElement, useState } from 'react'
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { ChatMessagesPanel } from './chat-messages-panel'
import { STARTER_PROMPTS } from './starter-prompts'
import { APICallError, type UIMessage } from 'ai'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE } from '@/lib/chat/stream-error'
import type { EventProposal } from '@/components/chat/tool-result-renderer'
import type { PendingHabit } from '@/lib/chat/pending-proposals'

// What useChat holds after the route streamed an error: the turn ended on the
// server, so a Retry starts the only turn (#335).
const serverError = (): Error => new Error(CHAT_STREAM_ERROR_MESSAGE)

// ai@7 UIMessage builders — messages are `parts` arrays, not a flat `content`
// string, and tool calls are `tool-<name>` parts gated on `state`.
function textMessage(id: string, role: 'user' | 'assistant', text: string): UIMessage {
  return { id, role, parts: [{ type: 'text', text }] }
}
function toolMessage(
  id: string,
  toolName: string,
  state: 'output-available' | 'input-available',
): UIMessage {
  const part = { type: `tool-${toolName}`, toolCallId: 'tc1', state, input: {}, output: {} }
  return { id, role: 'assistant', parts: [part as UIMessage['parts'][number]] }
}

const redirectToLoginMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/login-callback', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/login-callback')>()),
  redirectToLogin: redirectToLoginMock,
}))

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  Textarea: ({
    value,
    onChange,
    onKeyDown,
    ...rest
  }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea value={value} onChange={onChange} onKeyDown={onKeyDown} {...rest} />
  ),
  // Like the real Button, `asChild` renders the one child element instead of a <button>.
  Button: ({
    children,
    asChild,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { readonly asChild?: boolean }) =>
    asChild && isValidElement(children) ? children : <button {...rest}>{children}</button>,
}))

let capturedRendererProps: Record<string, unknown> | undefined
interface MockProposeEventResultProps {
  readonly toolCallId: string
  readonly result: {
    readonly title: string
    readonly recurrence?: string
    readonly recurrenceCount?: number
    readonly details?: unknown
    readonly color?: string | null
    readonly templateName?: string
  }
  readonly inlineDayPreview?: boolean
}
// cybond-specs#50: each assistant message's cards share one "Confirm all" batch.
let capturedBatchProps: Record<string, unknown> | undefined
vi.mock('@/components/chat/action-card-batch', () => ({
  ActionCardBatch: ({ children, ...props }: { children: React.ReactNode }) => {
    capturedBatchProps = props
    return <div data-testid="card-batch">{children}</div>
  },
}))
let capturedHabitProps: object | undefined
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedSeriesChanges: vi.fn() }))
vi.mock('@/components/chat/tool-result-renderer', () => ({
  ToolResultRenderer: (props: Record<string, unknown>) => {
    capturedRendererProps = props
    return <div data-testid="tool-result" />
  },
  ProposeEventResult: ({ toolCallId, result, inlineDayPreview }: MockProposeEventResultProps) => (
    <div
      data-testid="carried-proposal"
      data-tool-call-id={toolCallId}
      data-recurrence={result.recurrence ?? 'none'}
      data-recurrence-count={result.recurrenceCount ?? 'none'}
      data-inline-preview={String(inlineDayPreview)}
      data-details={JSON.stringify(result.details ?? null)}
      data-color={JSON.stringify(result.color)}
      data-template-name={result.templateName ?? 'none'}
    >
      {result.title}
    </div>
  ),
  ProposeHabitResult: (props: { proposal: { title: string }; seriesId?: string }) => {
    capturedHabitProps = props
    return <div data-testid="carried-habit">{props.proposal.title}</div>
  },
}))

const noopFns = {
  input: '',
  setInput: vi.fn(),
  handleSubmit: vi.fn(),
  isLoading: false,
  append: vi.fn(),
  onScheduleUpdate: vi.fn(),
  onItemConfirmed: vi.fn(),
  onRetry: vi.fn(),
}

/** Every decorative Cy avatar frame rendered inside `root`. */
function cyAvatars(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).filter((frame) =>
    decodeURIComponent(frame.querySelector('img')?.getAttribute('src') ?? '').includes(
      '/cy-avatar.png',
    ),
  )
}

function tokens(element: Element): string[] {
  return element.className.split(/\s+/)
}

describe('ChatMessagesPanel', () => {
  describe('starter prompts', () => {
    const handleSubmit = vi.fn()
    const append = vi.fn()

    beforeEach(() => {
      handleSubmit.mockClear()
      append.mockClear()
    })

    /** The panel with a live composer, as ChatSurface holds it. */
    function Harness({
      initialInput = '',
      ...overrides
    }: Partial<React.ComponentProps<typeof ChatMessagesPanel>> & {
      readonly initialInput?: string
    }): React.JSX.Element {
      const [input, setInput] = useState(initialInput)
      return (
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          input={input}
          setInput={setInput}
          handleSubmit={handleSubmit}
          append={append}
          showStarters
          {...overrides}
        />
      )
    }

    function starters(): readonly (string | null)[] {
      return STARTER_PROMPTS.map((name) => screen.queryByRole('button', { name })).map(
        (button) => button?.textContent ?? null,
      )
    }

    const NONE = STARTER_PROMPTS.map(() => null)

    it('offers three short prompts under the greeting, each a 44px button that wraps', () => {
      render(<Harness />)
      expect(STARTER_PROMPTS).toHaveLength(3)
      expect(starters()).toEqual(STARTER_PROMPTS)
      const group = screen.getByRole('group', { name: 'Things to ask Cy' })
      expect(group).toHaveClass('flex-wrap')
      for (const button of within(group).getAllByRole('button')) {
        expect(button).toHaveAttribute('type', 'button')
        expect(button).toHaveClass('min-h-11')
      }
      expect(screen.getByText('Ask me anything about your schedule.')).toBeInTheDocument()
    })

    it('puts a pressed prompt in the composer and focuses it, sending nothing', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.click(screen.getByRole('button', { name: STARTER_PROMPTS[1] }))
      const composer = screen.getByRole('textbox', { name: 'Message Cy' })
      expect(composer).toHaveValue(STARTER_PROMPTS[1])
      expect(composer).toHaveFocus()
      expect(handleSubmit).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    })

    it('lets the person swap one prompt for another until they edit it', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.click(screen.getByRole('button', { name: STARTER_PROMPTS[0] }))
      await user.click(screen.getByRole('button', { name: STARTER_PROMPTS[2] }))
      const composer = screen.getByRole('textbox', { name: 'Message Cy' })
      expect(composer).toHaveValue(STARTER_PROMPTS[2])
      await user.type(composer, ' Early')
      expect(composer).toHaveValue(`${STARTER_PROMPTS[2]} Early`)
      expect(starters()).toEqual(NONE)
    })

    it('goes away once the person types, so no draft is ever overwritten', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.type(screen.getByRole('textbox', { name: 'Message Cy' }), 'M')
      expect(starters()).toEqual(NONE)
      await user.clear(screen.getByRole('textbox', { name: 'Message Cy' }))
      expect(starters()).toEqual(STARTER_PROMPTS)
    })

    it.each([
      ['there is a message', { messages: [textMessage('1', 'user', 'Hello')] }],
      ['a reply is awaited', { isLoading: true }],
      ['something replaces the composer', { inputReplacement: <p>Top up</p> }],
      ['the host does not ask for them', { showStarters: false }],
      ['a draft is already there', { initialInput: 'Move my run' }],
    ])('shows none while %s', (_, overrides) => {
      render(<Harness {...overrides} />)
      expect(starters()).toEqual(NONE)
    })

    it('has no axe violations', async () => {
      const { container } = render(<Harness />)
      expect(await axe(container)).toHaveNoViolations()
    })
  })

  describe('icon tooltips', () => {
    it('names Send in a tooltip on hover, once there is something to send', async () => {
      const user = userEvent.setup()
      render(<ChatMessagesPanel messages={[]} {...noopFns} input="Hello" />)
      const send = screen.getByRole('button', { name: 'Send' })
      await user.hover(send)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Send')
    })
  })

  describe('Cy avatar (cybond-specs#12)', () => {
    it('centres a medium Cy directly above the empty-state greeting', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      const greeting = screen.getByText('Ask me anything about your schedule.')
      const avatar = greeting.previousElementSibling as HTMLElement
      expect(cyAvatars(greeting.parentElement as HTMLElement)).toEqual([avatar])
      expect(tokens(avatar)).toContain('size-12')
      expect(tokens(greeting.parentElement as HTMLElement)).toEqual(
        expect.arrayContaining(['flex', 'flex-col', 'items-center']),
      )
    })

    it('puts a small Cy beside each assistant row, top-aligned with its bubble', () => {
      const messages = [
        textMessage('1', 'user', 'Hello AI'),
        textMessage('2', 'assistant', 'Hello user'),
        toolMessage('3', 'showWeekCalendar', 'output-available'),
      ]
      render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      const textRow = screen.getByText('Hello user').closest('.flex.justify-start') as HTMLElement
      const toolRow = screen
        .getByTestId('tool-result')
        .closest('.flex.justify-start') as HTMLElement
      for (const row of [textRow, toolRow]) {
        const [avatar] = cyAvatars(row)
        expect(row.firstElementChild).toBe(avatar)
        expect(tokens(avatar as HTMLElement)).toEqual(
          expect.arrayContaining(['size-7', 'shrink-0', 'mt-0.5']),
        )
      }
      expect(tokens(textRow)).toContain('gap-2')
    })

    it('renders no row, and no Cy, for an in-flight assistant message with nothing visible', () => {
      const messages = [
        textMessage('1', 'user', 'Hello AI'),
        { id: '2', role: 'assistant', parts: [] } as UIMessage,
        toolMessage('3', 'showTaskCard', 'input-available'),
      ]
      const { container } = render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      expect(cyAvatars(container)).toHaveLength(0)
    })

    // cybond-specs#48: a charged tool-only turn stores an empty reply row (its
    // card is UI-only). Replayed after a reload, it draws no bubble and no Cy.
    it('renders no row, and no Cy, for a stored empty reply', () => {
      const messages = [
        textMessage('1', 'user', 'Show my balance'),
        textMessage('2', 'assistant', ''),
      ]
      const { container } = render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      expect(cyAvatars(container)).toHaveLength(0)
      expect(container.querySelector('.flex.justify-start')).toBeNull()
    })

    // getWeekSchedule (like getHabits and the create/update/delete tools) feeds
    // the model only: the renderer draws nothing for it, so neither does the row.
    it('renders no row, and no Cy, for a step whose only output the renderer draws as nothing', () => {
      const messages = [
        textMessage('1', 'user', 'What is on this week?'),
        toolMessage('2', 'getWeekSchedule', 'output-available'),
      ]
      const { container } = render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      expect(cyAvatars(container)).toHaveLength(0)
      expect(container.querySelector('.flex.justify-start')).toBeNull()
    })

    // A refused proposeMeasureEntry answers an error for the model: no card,
    // so the step earns no row either.
    it('renders no row, and no Cy, for a measure proposal the tool refused', () => {
      const refused = toolMessage('2', 'proposeMeasureEntry', 'output-available')
      ;(refused.parts[0] as { output: unknown }).output = { error: 'Measure not found' }
      const messages = [textMessage('1', 'user', 'Log 79.4 kg'), refused]
      const { container } = render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      expect(cyAvatars(container)).toHaveLength(0)
      expect(container.querySelector('.flex.justify-start')).toBeNull()
    })

    it('gives a measure proposal its Cy row', () => {
      const proposed = toolMessage('2', 'proposeMeasureEntry', 'output-available')
      ;(proposed.parts[0] as { output: unknown }).output = {
        measureId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
        measureName: 'Body weight',
        value: 79.4,
        unit: 'kg',
        date: '2027-02-14',
        amount: '79.4 kg',
      }
      const messages = [textMessage('1', 'user', 'Log 79.4 kg'), proposed]
      const { container } = render(<ChatMessagesPanel messages={messages} {...noopFns} />)
      expect(cyAvatars(container)).toHaveLength(1)
    })

    it('gives the loading dots the same avatar column as an assistant row', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} isLoading />)
      const row = screen.getByTestId('loading-dots').closest('.flex.justify-start') as HTMLElement
      const [avatar] = cyAvatars(row)
      expect(row.firstElementChild).toBe(avatar)
      expect(tokens(avatar as HTMLElement)).toContain('size-7')
      expect(tokens(row)).toContain('gap-2')
    })

    it('gives the error row the same avatar column as an assistant row', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} error={serverError()} />)
      const row = screen.getByRole('alert').closest('.flex.justify-start') as HTMLElement
      const [avatar] = cyAvatars(row)
      expect(row.firstElementChild).toBe(avatar)
      expect(tokens(avatar as HTMLElement)).toContain('size-7')
      expect(tokens(row)).toContain('gap-2')
    })

    it("never puts Cy beside the person's own messages", () => {
      render(<ChatMessagesPanel messages={[textMessage('1', 'user', 'Hello AI')]} {...noopFns} />)
      const row = screen.getByText('Hello AI').closest('.flex.justify-end') as HTMLElement
      expect(cyAvatars(row)).toHaveLength(0)
    })

    it('puts a small Cy beside each carried proposal card', () => {
      const carried = [
        {
          toolCallId: 'call-1',
          title: 'Dentist',
          date: '2026-06-03',
          start: '14:00',
          end: '15:00',
        },
      ]
      render(<ChatMessagesPanel messages={[]} {...noopFns} carriedProposals={carried} />)
      const row = screen
        .getByTestId('carried-proposal')
        .closest('.flex.justify-start') as HTMLElement
      const [avatar] = cyAvatars(row)
      expect(row.firstElementChild).toBe(avatar)
      expect(tokens(avatar as HTMLElement)).toContain('size-7')
    })
  })

  it('renders empty state when no messages', () => {
    render(<ChatMessagesPanel messages={[]} {...noopFns} />)
    expect(screen.getByText('Ask me anything about your schedule.')).toBeInTheDocument()
  })

  it('renders user message', () => {
    const messages = [textMessage('1', 'user', 'Hello AI')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(screen.getByText('Hello AI')).toBeInTheDocument()
  })

  it('shows a stored denial as plain words, with its reason, never the raw line', () => {
    const messages = [
      textMessage('1', 'user', '[DENY] Lunch — 2027-01-05 12:00–13:00 reason: too late'),
      textMessage('2', 'user', '[DENY]'),
    ]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(
      screen.getByText(
        (_, node) =>
          node?.textContent === 'Declined: Lunch — 2027-01-05 12:00–13:00\nReason: too late' &&
          node.tagName === 'P',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Declined')).toBeInTheDocument()
    expect(screen.queryByText(/\[DENY\]/)).not.toBeInTheDocument()
  })

  it('leaves an assistant row that quotes a deny line as it was written', () => {
    const messages = [textMessage('1', 'assistant', '[DENY] Lunch')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(screen.getByText('[DENY] Lunch')).toBeInTheDocument()
  })

  describe('a stored plan change', () => {
    const PROPOSED = 'Proposed: Change the plan of Strength: less Row. 3 sets of 8 → 2 sets of 8'
    const DONE = 'Changed the plan of Strength: less Row. 3 sets of 8 → 2 sets of 8'
    const proposed = textMessage('1', 'assistant', PROPOSED)

    it('reads as done once its save is in the chat, and the save line stays hidden', () => {
      const saved = textMessage('2', 'user', '[CONFIRMED] Changed the plan of Strength: less Row')
      render(<ChatMessagesPanel messages={[proposed, saved]} {...noopFns} />)
      expect(screen.getByText(DONE)).toBeInTheDocument()
      expect(screen.queryByText(/Proposed:|\[CONFIRMED\]/)).not.toBeInTheDocument()
    })

    it.each([
      ['undecided', []],
      [
        'declined',
        [
          textMessage(
            '2',
            'user',
            '[DENY] Change the plan of Strength: less Row reason: too light',
          ),
        ],
      ],
    ])('still reads as proposed when %s', (_, after) => {
      render(<ChatMessagesPanel messages={[proposed, ...after]} {...noopFns} />)
      expect(screen.getByText(PROPOSED)).toBeInTheDocument()
    })
  })

  it('renders assistant message', () => {
    const messages = [textMessage('1', 'assistant', 'Hello user')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(screen.getByText('Hello user')).toBeInTheDocument()
  })

  it('renders loading dots when isLoading', () => {
    render(<ChatMessagesPanel messages={[]} {...noopFns} isLoading />)
    expect(screen.getByTestId('loading-dots')).toBeInTheDocument()
    expect(screen.queryByText('Cy is still replying…')).not.toBeInTheDocument()
  })

  // #48: after a reload mid-reply, the row says what the dots are waiting on.
  // A live region that mounts with its text is not reliably announced, so it
  // mounts empty and the note is filled in after.
  const noteRegion = (): HTMLElement =>
    within(screen.getByTestId('loading-dots')).getByRole('status')
  it('announces a loading note beside the dots, filled in after the region mounts', async () => {
    render(
      <ChatMessagesPanel
        messages={[]}
        {...noopFns}
        isLoading
        loadingNote="Cy is still replying…"
      />,
    )
    const region = noteRegion()
    expect(region).toBeEmptyDOMElement()
    await vi.waitFor(() => expect(region).toHaveTextContent('Cy is still replying…'))
    expect(noteRegion()).toBe(region)
  })

  it('keeps the region while the note changes, and swaps its text', async () => {
    const view = render(
      <ChatMessagesPanel messages={[]} {...noopFns} isLoading loadingNote="Still working…" />,
    )
    const region = noteRegion()
    await vi.waitFor(() => expect(region).toHaveTextContent('Still working…'))
    view.rerender(
      <ChatMessagesPanel
        messages={[]}
        {...noopFns}
        isLoading
        loadingNote="Cy is still replying…"
      />,
    )
    await vi.waitFor(() => expect(region).toHaveTextContent('Cy is still replying…'))
    expect(noteRegion()).toBe(region)
  })

  it('a region unmounted before its first frame fills nothing in', () => {
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    try {
      const view = render(
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          isLoading
          loadingNote="Cy is still replying…"
        />,
      )
      view.unmount()
      expect(cancel).toHaveBeenCalled()
    } finally {
      cancel.mockRestore()
    }
  })

  it('shows no loading note when not loading', () => {
    render(<ChatMessagesPanel messages={[]} {...noopFns} loadingNote="Cy is still replying…" />)
    expect(screen.queryByText('Cy is still replying…')).not.toBeInTheDocument()
  })

  it('renders send button', () => {
    render(<ChatMessagesPanel messages={[]} {...noopFns} />)
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('calls setInput when typing in textarea', () => {
    const setInput = vi.fn()
    render(<ChatMessagesPanel messages={[]} {...noopFns} setInput={setInput} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
    expect(setInput).toHaveBeenCalledWith('hello')
  })

  it('calls handleSubmit on Enter key in textarea', () => {
    const handleSubmit = vi.fn()
    render(<ChatMessagesPanel messages={[]} {...noopFns} handleSubmit={handleSubmit} />)
    const textarea = screen.getByRole('textbox')
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })
    expect(handleSubmit).toHaveBeenCalled()
  })

  // A reply still on its way: Enter must not start a second send (Send is disabled too).
  it('does not submit on Enter while loading', () => {
    const handleSubmit = vi.fn()
    render(<ChatMessagesPanel messages={[]} {...noopFns} handleSubmit={handleSubmit} isLoading />)
    const textarea = screen.getByRole('textbox')
    const notPrevented = fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false })
    expect(handleSubmit).not.toHaveBeenCalled()
    // Still no newline from the bare Enter.
    expect(notPrevented).toBe(false)
  })

  it('does not submit on Shift+Enter', () => {
    const handleSubmit = vi.fn()
    render(<ChatMessagesPanel messages={[]} {...noopFns} handleSubmit={handleSubmit} />)
    const textarea = screen.getByRole('textbox')
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(handleSubmit).not.toHaveBeenCalled()
  })

  it('renders tool invocations from assistant message', () => {
    const messages = [toolMessage('1', 'showTaskCard', 'output-available')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(screen.getByTestId('tool-result')).toBeInTheDocument()
  })

  it('threads the event-proposal callbacks through to the tool renderer', () => {
    const onEventProposed = vi.fn()
    const onEventResolved = vi.fn()
    const messages = [toolMessage('1', 'proposeEvent', 'output-available')]
    render(
      <ChatMessagesPanel
        messages={messages}
        {...noopFns}
        onEventProposed={onEventProposed}
        onEventResolved={onEventResolved}
      />,
    )
    expect(capturedRendererProps?.onEventProposed).toBe(onEventProposed)
    expect(capturedRendererProps?.onEventResolved).toBe(onEventResolved)
  })

  it("wraps each assistant message's tool results in one Confirm-all batch", () => {
    const append = vi.fn()
    const onItemConfirmed = vi.fn()
    const messages = [
      textMessage('1', 'user', 'Clear my week'),
      toolMessage('2', 'proposeAction', 'output-available'),
    ]
    render(
      <ChatMessagesPanel
        messages={messages}
        {...noopFns}
        append={append}
        onItemConfirmed={onItemConfirmed}
      />,
    )
    const batches = screen.getAllByTestId('card-batch')
    expect(batches).toHaveLength(1)
    expect(within(batches[0]!).getByTestId('tool-result')).toBeInTheDocument()
    // The line reaches the caller with the id of the reply its card came from.
    const line = { role: 'user', content: '[CONFIRMED] Delete Gym' }
    ;(capturedBatchProps?.append as (message: object) => void)(line)
    expect(append).toHaveBeenCalledWith(line, '2')
    expect(capturedBatchProps?.onItemConfirmed).toBe(onItemConfirmed)
  })

  it('threads inlineDayPreview through to the tool renderer', () => {
    const messages = [toolMessage('1', 'proposeEvent', 'output-available')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} inlineDayPreview />)
    expect(capturedRendererProps?.inlineDayPreview).toBe(true)
  })

  it('filters out tool parts that have not produced output yet', () => {
    const messages = [toolMessage('1', 'showTaskCard', 'input-available')]
    render(<ChatMessagesPanel messages={messages} {...noopFns} />)
    expect(screen.queryByTestId('tool-result')).not.toBeInTheDocument()
  })

  // #801: the page reads as a chat. Each bubble is rounded with one squarer
  // corner on its speaker's side, pointing at who said it.
  describe('message bubbles', () => {
    it("puts the person's message on the right, on the accent, its tail at the bottom right", () => {
      render(<ChatMessagesPanel messages={[textMessage('1', 'user', 'Hello Cy')]} {...noopFns} />)
      const bubble = screen.getByText('Hello Cy').parentElement as HTMLElement
      expect(bubble.parentElement).toHaveClass('justify-end')
      expect(tokens(bubble)).toEqual(expect.arrayContaining(['bg-accent', 'rounded-2xl']))
      expect(tokens(bubble)).toContain('rounded-br-md')
    })

    it("puts Cy's message on the left, on the raised surface, its tail at the bottom left", () => {
      render(
        <ChatMessagesPanel messages={[textMessage('1', 'assistant', 'Hi there')]} {...noopFns} />,
      )
      const bubble = screen.getByText('Hi there').parentElement as HTMLElement
      expect(bubble.closest('.flex.justify-start')).not.toBeNull()
      expect(tokens(bubble)).toEqual(
        expect.arrayContaining(['bg-surface-raised', 'rounded-2xl', 'rounded-bl-md']),
      )
    })
  })

  // #894 ruling: a turn its deadline cut short is replayed after a reload as a
  // cut-off message (no parts, cut-off metadata): "Cy was cut off" under the
  // question, in plain text, with Retry to run the turn again.
  describe('a cut-off row (#894)', () => {
    const asked = textMessage('u1', 'user', 'Plan my week')
    const cutOff: UIMessage = { id: 'c1', role: 'assistant', parts: [], metadata: { cutOff: true } }

    it('says Cy was cut off under the question, from Cy, with Retry', async () => {
      const { container } = render(<ChatMessagesPanel messages={[asked, cutOff]} {...noopFns} />)
      const note = screen.getByText('Cy was cut off.')
      const row = note.closest('.justify-start') as HTMLElement
      expect(cyAvatars(row)).toHaveLength(1)
      expect(within(row).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      // History, not a fresh failure: no alert.
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('its Retry calls onRetry once, bare', () => {
      const onRetry = vi.fn()
      render(<ChatMessagesPanel messages={[asked, cutOff]} {...noopFns} onRetry={onRetry} />)
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledTimes(1)
      expect(onRetry).toHaveBeenCalledWith()
    })

    it('offers no Retry once a newer question follows it', () => {
      const next = textMessage('u2', 'user', 'Just Monday then')
      render(<ChatMessagesPanel messages={[asked, cutOff, next]} {...noopFns} />)
      expect(screen.getByText('Cy was cut off.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('offers no Retry while a turn is loading', () => {
      render(<ChatMessagesPanel messages={[asked, cutOff]} {...noopFns} isLoading />)
      expect(screen.getByText('Cy was cut off.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('leaves Retry to the error row when there is one', () => {
      render(<ChatMessagesPanel messages={[asked, cutOff]} {...noopFns} error={serverError()} />)
      expect(screen.getByText('Cy was cut off.')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
      expect(screen.getByRole('alert')).toHaveTextContent(CHAT_STREAM_ERROR_MESSAGE)
    })

    it('an assistant message with no parts and no cut-off metadata still shows nothing', () => {
      const empty: UIMessage = { id: 'e1', role: 'assistant', parts: [] }
      render(<ChatMessagesPanel messages={[asked, empty]} {...noopFns} />)
      expect(screen.queryByText('Cy was cut off.')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })
  })

  // cybond-specs#60: a turn that wrote to the calendar and then stopped short
  // stays answered (its Retry would write twice), so it offers no Retry; its
  // reply says, in plain text, that Cy stopped early.
  describe('a reply that stopped early after a calendar write (cybond-specs#60)', () => {
    const asked = textMessage('u1', 'user', 'Move Morning run to 7 every day next week')
    const stoppedEarly = { stoppedEarly: true }

    it('says Cy stopped early, from Cy, with no Retry and no alert', async () => {
      const wrote: UIMessage = { id: 'a1', role: 'assistant', parts: [], metadata: stoppedEarly }
      const { container } = render(<ChatMessagesPanel messages={[asked, wrote]} {...noopFns} />)
      const note = screen.getByText('Cy stopped early.')
      const row = note.closest('.justify-start') as HTMLElement
      expect(cyAvatars(row)).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('says so under the text the reply had', () => {
      const wrote: UIMessage = {
        ...textMessage('a1', 'assistant', 'Moved Monday.'),
        metadata: stoppedEarly,
      }
      render(<ChatMessagesPanel messages={[asked, wrote]} {...noopFns} />)
      const text = screen.getByText('Moved Monday.')
      const note = screen.getByText('Cy stopped early.')
      expect(text.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('a reply with no such metadata has no note', () => {
      render(
        <ChatMessagesPanel
          messages={[asked, textMessage('a1', 'assistant', 'Moved Monday.')]}
          {...noopFns}
        />,
      )
      expect(screen.queryByText('Cy stopped early.')).not.toBeInTheDocument()
    })
  })

  describe('error state', () => {
    it('renders the error message and a Retry button when an error is present', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} error={serverError()} />)
      expect(screen.getByText("Cy couldn't respond. Try again.")).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })

    it('announces the failure as an alert in the destructive text tone', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} error={serverError()} />)
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent("Cy couldn't respond. Try again.")
      expect(alert).toHaveClass('text-destructive-text')
    })

    it('calls onRetry once when Retry is clicked', () => {
      const onRetry = vi.fn()
      render(
        <ChatMessagesPanel messages={[]} {...noopFns} error={serverError()} onRetry={onRetry} />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('does not render error UI when there is no error', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(screen.queryByText("Cy couldn't respond. Try again.")).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('does not render loading dots when an error is present', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} isLoading error={serverError()} />)
      expect(screen.queryByTestId('loading-dots')).not.toBeInTheDocument()
    })

    // #383: a request the route refuses (400, 403) fails the same way on every
    // Retry, so the row offers a reload instead; other failures keep Retry.
    const httpError = (statusCode: number, responseBody = '{"error":"x"}'): APICallError =>
      new APICallError({
        message: responseBody,
        url: '/api/chat',
        requestBodyValues: undefined,
        statusCode,
        responseBody,
      })

    it.each([400, 403])('offers a reload, not Retry, after a %i', (statusCode) => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      try {
        render(
          <ChatMessagesPanel
            messages={[]}
            {...noopFns}
            error={httpError(statusCode)}
            onRetry={onRetry}
          />,
        )
        expect(screen.getByRole('alert')).toHaveTextContent("Cy can't continue this chat.")
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Reload to continue' }))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
      } finally {
        reload.mockRestore()
      }
    })

    // cybond-specs#48: a 409 is a second turn while one is still in flight (a
    // Retry after a dropped connection, another tab). A Retry would only be
    // refused again, or ask twice once the first lands, so the row offers a
    // reload, which shows the reply in flight or the one that landed.
    it('says Cy is still answering after a 409 for this chat, and offers a reload, not Retry', async () => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      try {
        const { container } = render(
          <ChatMessagesPanel
            messages={[]}
            {...noopFns}
            error={httpError(409, '{"error":"turn_in_flight","here":true}')}
            onRetry={onRetry}
          />,
        )
        expect(screen.getByRole('alert')).toHaveTextContent('Cy is still answering.')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Reload to see the reply' }))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
        expect(await axe(container)).toHaveNoViolations()
      } finally {
        reload.mockRestore()
      }
    })

    // #48 review: a Retry whose reply already landed is refused with an
    // answered flag. The reply is stored, so the row says so and offers the
    // reload that shows it.
    it('says Cy already answered after a 409 flagged answered, and offers a reload', async () => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      try {
        const { container } = render(
          <ChatMessagesPanel
            messages={[]}
            {...noopFns}
            error={httpError(409, '{"error":"turn_in_flight","here":true,"answered":true}')}
            onRetry={onRetry}
          />,
        )
        expect(screen.getByRole('alert')).toHaveTextContent('Cy already answered.')
        expect(screen.getByRole('alert')).not.toHaveTextContent('still answering')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Reload to see the reply' }))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
        expect(await axe(container)).toHaveNoViolations()
      } finally {
        reload.mockRestore()
      }
    })

    // #878: the message is already stored (a resend, a stale tab, a second
    // POST at once), answered or not. The row claims no reply, says it was
    // sent, and offers the reload that shows where it stands.
    it('says the message was already sent after a 409 flagged stored, and offers a reload', async () => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      try {
        const { container } = render(
          <ChatMessagesPanel
            messages={[]}
            {...noopFns}
            error={httpError(409, '{"error":"turn_in_flight","here":true,"stored":true}')}
            onRetry={onRetry}
          />,
        )
        const alert = screen.getByRole('alert')
        expect(alert).toHaveTextContent('This message was already sent.')
        expect(alert).not.toHaveTextContent('Cy already answered')
        expect(alert).not.toHaveTextContent('still answering')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Reload to see where it stands' }))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
        expect(await axe(container)).toHaveNoViolations()
      } finally {
        reload.mockRestore()
      }
    })

    // #883: a reload from the error row goes through the surface's onReload,
    // which keeps the composer's text across it; the bare reload is only for a
    // panel given none.
    it.each([
      ['a 409 for this chat', httpError(409, '{"error":"turn_in_flight","here":true}')],
      ['a lost connection', new TypeError('Failed to fetch')],
      ['a refused request', httpError(400)],
    ])('after %s, its reload is the one the surface gives', (_, error) => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onReload = vi.fn()
      const onRetry = vi.fn()
      try {
        render(
          <ChatMessagesPanel
            messages={[]}
            {...noopFns}
            error={error}
            onRetry={onRetry}
            onReload={onReload}
          />,
        )
        fireEvent.click(screen.getByRole('button', { name: /^Reload/ }))
        expect(onReload).toHaveBeenCalledTimes(1)
        expect(reload).not.toHaveBeenCalled()
        expect(onRetry).not.toHaveBeenCalled()
      } finally {
        reload.mockRestore()
      }
    })

    // #48 review: the lock is per user. A turn in another chat brings no reply
    // to this page, so nothing here promises one, and no Retry or reload is
    // offered: the unsent text waits in the composer for a second try.
    it.each([
      [
        'another chat',
        '{"error":"turn_in_flight","here":false}',
        'Cy is still answering in another chat. Try again in a moment.',
      ],
      [
        'a chat it cannot name',
        '{"error":"turn_in_flight"}',
        'Cy is still answering. Try again in a moment.',
      ],
    ])('after a 409 for %s: says so, offers no reload and no Retry', async (_, body, message) => {
      const { container } = render(
        <ChatMessagesPanel messages={[]} {...noopFns} error={httpError(409, body)} />,
      )
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent(message)
      // The error row holds its message only (the composer's Send is elsewhere).
      expect(within(alert.parentElement!).queryByRole('button')).not.toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    // #48 review: an error the route streams reaches useChat as its fixed text;
    // anything else that is no HTTP answer is the connection failing after the
    // POST went out. The turn may still be running on the server, so a Retry
    // (regenerate) could store the question twice and charge twice: the row
    // offers a reload, which shows the reply in flight or the one that landed.
    it.each([
      ['a fetch that failed', new TypeError('Failed to fetch')],
      ['a stream that broke', new TypeError('network error')],
      ['any other failure on the way', new Error('boom')],
    ])('offers a reload, never Retry, after %s', async (_, error) => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      try {
        const { container } = render(
          <ChatMessagesPanel messages={[]} {...noopFns} error={error} onRetry={onRetry} />,
        )
        expect(screen.getByRole('alert')).toHaveTextContent('The connection to Cy dropped.')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Reload to see the reply' }))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(onRetry).not.toHaveBeenCalled()
        expect(await axe(container)).toHaveNoViolations()
      } finally {
        reload.mockRestore()
      }
    })

    // #422, #461: an expired session (401) cannot be retried either; the row
    // sends the person to sign-in, to come back to this page.
    it('offers sign-in, not Retry, after a 401, and goes to /login with this page', () => {
      const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
      const onRetry = vi.fn()
      redirectToLoginMock.mockReset()
      try {
        render(
          <ChatMessagesPanel messages={[]} {...noopFns} error={httpError(401)} onRetry={onRetry} />,
        )
        expect(screen.getByRole('alert')).toHaveTextContent('You are signed out.')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Reload to continue' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }))
        expect(redirectToLoginMock).toHaveBeenCalledExactlyOnceWith()
        expect(reload).not.toHaveBeenCalled()
        expect(onRetry).not.toHaveBeenCalled()
      } finally {
        reload.mockRestore()
      }
    })

    // #464: a 402 (out of tokens) fails every Retry until the balance changes, so the
    // row points at /tokens, the same destination as the zero-balance composer.
    it('offers a Get tokens link, not Retry, after a 402', async () => {
      const { container } = render(
        <ChatMessagesPanel messages={[]} {...noopFns} error={httpError(402)} onRetry={vi.fn()} />,
      )
      expect(screen.getByRole('alert')).toHaveTextContent("You're out of tokens.")
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Get tokens' })).toHaveAttribute('href', '/tokens')
      expect(await axe(container)).toHaveNoViolations()
    })

    // After a 402 ChatSurface refetches the balance and replaces the composer with its own
    // Get tokens link, so the error row keeps its message but drops the second link.
    it('shows one Get tokens link when the composer is replaced after a 402', () => {
      render(
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          error={httpError(402)}
          inputReplacement={<a href="/tokens">Get tokens</a>}
        />,
      )
      expect(screen.getByRole('alert')).toHaveTextContent("You're out of tokens.")
      expect(screen.getAllByRole('link', { name: 'Get tokens' })).toHaveLength(1)
    })

    // #486: Retry is wired bare, so the click event is never passed to regenerate.
    it('calls onRetry with no arguments when Retry is clicked', () => {
      const onRetry = vi.fn()
      render(
        <ChatMessagesPanel messages={[]} {...noopFns} error={serverError()} onRetry={onRetry} />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledExactlyOnceWith()
    })

    it.each([
      ['a 429', httpError(429)],
      ['a 500', httpError(500)],
      ['a 503', httpError(503)],
      ['an error the route streamed', serverError()],
    ])('keeps Retry after %s', (_, error) => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} error={error} />)
      expect(screen.getByRole('alert')).toHaveTextContent("Cy couldn't respond. Try again.")
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reload to continue' })).not.toBeInTheDocument()
    })
  })

  // The same request would be cut again, so the row offers no way to send it again.
  describe('a reply that was too large for one answer', () => {
    it.each([
      ['a first send', false],
      ['a Retry', true],
    ])('after %s: says so, with no Retry and the composer open', (_, retryRefused) => {
      render(
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          input="Just Monday then"
          error={new Error(CHAT_TOO_LARGE_MESSAGE)}
          retryRefused={retryRefused}
        />,
      )
      expect(screen.getByRole('alert')).toHaveTextContent(CHAT_TOO_LARGE_MESSAGE)
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /send/i })).toBeEnabled()
    })
  })

  describe('carriedProposals', () => {
    const carried = [
      { toolCallId: 'call-1', title: 'Dentist', date: '2026-06-03', start: '14:00', end: '15:00' },
      {
        toolCallId: 'call-2',
        title: 'Standup',
        date: '2026-06-01',
        start: '09:00',
        end: '09:15',
        recurrence: 'weekly' as const,
        recurrenceDays: ['Mon', 'Fri'] as const,
        recurrenceCount: 8,
      },
    ]

    describe('where a decided one sits', () => {
      const said = (id: string) => ({
        id,
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: `line ${id}` }],
      })
      const panel = (ids: readonly string[]) => (
        <ChatMessagesPanel
          messages={ids.map(said)}
          {...noopFns}
          carriedProposals={[{ ...carried[0]!, outcome: 'confirmed' as const }, carried[1]!]}
        />
      )
      const order = (): string[] =>
        screen.getByTestId('chat-scroll').textContent!.match(/line [a-z]|Dentist|Standup/g)!

      it.each([
        ['more are sent', ['a', 'b', 'c'], ['line a', 'line b', 'Dentist', 'line c']],
        ['older rows come in', ['z', 'a', 'b', 'c'], ['line z', 'line a', 'line b', 'Dentist']],
        ['the row before it goes', ['a', 'c'], ['line a', 'Dentist', 'line c']],
        ['all it had followed goes', ['c'], ['Dentist', 'line c']],
      ])('stays with the messages it was restored after as %s', (_, ids, expected) => {
        const view = render(panel(['a', 'b']))
        const card = screen.getByText('Dentist')
        view.rerender(panel(ids))
        expect(order().slice(0, expected.length)).toEqual(expected)
        expect(order().at(-1)).toBe('Standup')
        // Moved, never drawn anew.
        expect(screen.getByText('Dentist')).toBe(card)
      })
    })

    it('renders one card per carried proposal, echoing title and recurrence', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} carriedProposals={carried} />)
      const cards = screen.getAllByTestId('carried-proposal')
      expect(cards).toHaveLength(2)
      expect(screen.getByText('Dentist')).toBeInTheDocument()
      const standup = cards.find((c) => c.getAttribute('data-tool-call-id') === 'call-2')
      expect(standup).toHaveAttribute('data-recurrence', 'weekly')
      expect(standup).toHaveAttribute('data-recurrence-count', '8')
    })

    it('carries the template blocks, colour and name into the card (cybond-specs#45)', () => {
      const details = [
        {
          id: 'b6a1e3f0-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
          kind: 'note' as const,
          text: 'Rest',
          shared: false,
        },
      ]
      const templated: readonly EventProposal[] = [
        { ...carried[0]!, details, color: 'blue', templateName: 'Leg day' },
      ]
      render(<ChatMessagesPanel messages={[]} {...noopFns} carriedProposals={templated} />)
      const card = screen.getByTestId('carried-proposal')
      expect(card).toHaveAttribute('data-details', JSON.stringify(details))
      expect(card).toHaveAttribute('data-color', '"blue"')
      expect(card).toHaveAttribute('data-template-name', 'Leg day')
    })

    it('renders a carried habit under its own series id, and passes on what it reports', () => {
      const habit: PendingHabit = {
        toolCallId: 'call-h',
        seriesId: '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
        proposal: {
          title: 'Evening reading',
          date: '2026-01-05',
          weeklyTarget: 1,
          sessions: [{ day: 'Mon', date: '2026-01-05', start: '21:00', end: '21:20', minutes: 20 }],
        },
      }
      const onHabitProposed = vi.fn()
      const onEventResolved = vi.fn()
      render(
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          carriedProposals={[habit]}
          onHabitProposed={onHabitProposed}
          onEventResolved={onEventResolved}
        />,
      )
      expect(screen.getByTestId('carried-habit')).toHaveTextContent('Evening reading')
      expect(capturedHabitProps).toMatchObject({
        ...habit,
        append: noopFns.append,
        onHabitProposed,
        onEventResolved,
      })
    })

    it('leaves the inline day preview unset on carried cards', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} carriedProposals={carried} />)
      const cards = screen.getAllByTestId('carried-proposal')
      cards.forEach((card) => expect(card).toHaveAttribute('data-inline-preview', 'undefined'))
    })

    it('renders no carried cards when the prop is absent', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(screen.queryByTestId('carried-proposal')).not.toBeInTheDocument()
    })

    it('renders no carried cards for an empty array', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} carriedProposals={[]} />)
      expect(screen.queryByTestId('carried-proposal')).not.toBeInTheDocument()
    })
  })

  describe('accessibility and motion', () => {
    let scrollSpy: ReturnType<typeof vi.fn>
    const originalScrollIntoView = Element.prototype.scrollIntoView

    function stubReducedMotion(reduce: boolean): void {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: reduce && query === '(prefers-reduced-motion: reduce)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }))
    }

    beforeEach(() => {
      scrollSpy = vi.fn()
      Element.prototype.scrollIntoView = scrollSpy as unknown as Element['scrollIntoView']
    })

    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView
      vi.unstubAllGlobals()
    })

    it('names the composer "Message Cy" for screen readers', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(screen.getByRole('textbox', { name: /message cy/i })).toBeInTheDocument()
    })

    it('scrolls new messages into view smoothly by default', () => {
      stubReducedMotion(false)
      render(<ChatMessagesPanel messages={[textMessage('1', 'user', 'hi')]} {...noopFns} />)
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth' })
    })

    it('jumps instead of gliding when the user asks for reduced motion', () => {
      stubReducedMotion(true)
      render(<ChatMessagesPanel messages={[textMessage('1', 'user', 'hi')]} {...noopFns} />)
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto' })
    })

    it('only bounces the typing dots when motion is allowed', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} isLoading />)
      const dots = screen.getByTestId('loading-dots').querySelectorAll('span')
      expect(dots).toHaveLength(3)
      dots.forEach((dot) => {
        expect(dot).toHaveClass('motion-safe:animate-bounce')
        expect(dot).not.toHaveClass('animate-bounce')
      })
    })

    it('has no axe violations with a conversation, typing dots and the composer', async () => {
      render(
        <main>
          <ChatMessagesPanel
            messages={[textMessage('1', 'user', 'hi'), textMessage('2', 'assistant', 'hello')]}
            {...noopFns}
            isLoading
          />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })

  // #422: the composer stops at the length /api/chat accepts, so typed text
  // is never lost to a 400.
  describe('composer length limit', () => {
    const COUNTER_FROM_RATIO = 0.9
    const COUNTER_FROM = MAX_CHAT_MESSAGE_LENGTH * COUNTER_FROM_RATIO
    const composer = (): HTMLElement => screen.getByRole('textbox', { name: 'Message Cy' })
    const withInput = (length: number): React.JSX.Element => (
      <main>
        <ChatMessagesPanel messages={[]} {...noopFns} input={'a'.repeat(length)} />
      </main>
    )

    it("caps the composer at the route's own message length", () => {
      render(withInput(0))
      expect(composer()).toHaveAttribute('maxlength', String(MAX_CHAT_MESSAGE_LENGTH))
    })

    it('shows no counter, and announces nothing, below 90% of the limit', () => {
      render(withInput(COUNTER_FROM - 1))
      expect(screen.queryByText(/\/ 50,000/)).not.toBeInTheDocument()
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
      expect(composer()).not.toHaveAttribute('aria-describedby')
    })

    it('shows the count against the limit from 90% on, described on the composer', () => {
      render(withInput(COUNTER_FROM))
      const counter = screen.getByText('45,000 / 50,000')
      expect(counter).toHaveClass('text-muted-foreground')
      expect(composer()).toHaveAttribute('aria-describedby', counter.id)
    })

    it('announces politely that the limit is near, once, not on every keystroke', () => {
      const { rerender } = render(withInput(COUNTER_FROM))
      const status = screen.getByRole('status')
      expect(status).toHaveAttribute('aria-live', 'polite')
      expect(status).toHaveTextContent('Approaching the 50,000 character limit.')
      rerender(withInput(COUNTER_FROM + 1))
      expect(screen.getByRole('status')).toBe(status)
      expect(status).toHaveTextContent('Approaching the 50,000 character limit.')
    })

    it('marks and announces the limit once it is reached', () => {
      render(withInput(MAX_CHAT_MESSAGE_LENGTH))
      expect(screen.getByText('50,000 / 50,000')).toHaveClass('text-destructive-text')
      expect(screen.getByRole('status')).toHaveTextContent('Character limit reached.')
    })

    it('has no axe violations with the counter showing', async () => {
      render(withInput(MAX_CHAT_MESSAGE_LENGTH))
      expect(screen.getByText('50,000 / 50,000')).toBeInTheDocument()
      expect(await axe(document.body)).toHaveNoViolations()
    })
  })

  describe('inputReplacement', () => {
    it('renders the replacement node instead of the form when inputReplacement is provided', () => {
      render(
        <ChatMessagesPanel
          messages={[]}
          {...noopFns}
          inputReplacement={<div data-testid="custom-replacement">No input</div>}
        />,
      )
      expect(screen.getByTestId('custom-replacement')).toBeInTheDocument()
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /send/i })).not.toBeInTheDocument()
    })

    it('renders the form when inputReplacement is not provided', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(screen.getByRole('textbox')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /send/i })).toBeInTheDocument()
      expect(screen.queryByTestId('custom-replacement')).not.toBeInTheDocument()
    })
  })

  // #266: a send that never left (the popup's lazy create failed) says so at
  // the composer, which holds the text again; there is no reply to retry.
  describe('composerError', () => {
    it('says why the send did not go, at the composer, with no Retry', async () => {
      const { container } = render(
        <ChatMessagesPanel messages={[]} {...noopFns} composerError="Not sent." />,
      )
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('Not sent.')
      expect(alert.closest('form')).not.toBeNull()
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()
    })

    it('shows nothing without one', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  // The composer is one 44px row (the library Textarea's own floor is 80px)
  // and grows with what is typed, up to max-h-32, where it starts to scroll.
  describe('composer size', () => {
    const LINE_PX = 20
    const PADDING_PX = 16
    // happy-dom does no layout, so scrollHeight is derived from the line count.
    beforeEach(() => {
      Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
        configurable: true,
        get(this: HTMLTextAreaElement) {
          return this.value.split('\n').length * LINE_PX + PADDING_PX
        },
      })
    })

    afterEach(() => {
      delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight
    })

    function composer(): HTMLTextAreaElement {
      return screen.getByRole('textbox', { name: 'Message Cy' }) as HTMLTextAreaElement
    }

    it('starts as one 44px row that may grow to max-h-32', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} />)
      expect(composer()).toHaveAttribute('rows', '1')
      expect(composer()).toHaveClass('min-h-11', 'max-h-32')
    })

    it('grows to fit each new line', () => {
      const { rerender } = render(<ChatMessagesPanel messages={[]} {...noopFns} input="one" />)
      expect(composer().style.height).toBe(`${LINE_PX + PADDING_PX}px`)
      rerender(<ChatMessagesPanel messages={[]} {...noopFns} input={'one\ntwo\nthree'} />)
      expect(composer().style.height).toBe(`${3 * LINE_PX + PADDING_PX}px`)
    })

    // An empty box is never measured: the placeholder can wrap at the width the
    // panel has before its first layout, which left a 58px box live. The CSS
    // floor (min-h-11) owns the empty height.
    it('drops the inline height once the input clears after a send', () => {
      const { rerender } = render(
        <ChatMessagesPanel messages={[]} {...noopFns} input={'one\ntwo'} />,
      )
      rerender(<ChatMessagesPanel messages={[]} {...noopFns} input="" />)
      expect(composer().style.height).toBe('')
    })

    it('never sets an inline height while the input is empty', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} input="" />)
      expect(composer().style.height).toBe('')
    })

    it('keeps a 44px Send button at the bottom edge as the composer grows', () => {
      render(<ChatMessagesPanel messages={[]} {...noopFns} input="hi" />)
      const send = screen.getByRole('button', { name: 'Send' })
      expect(send).toHaveClass('size-11')
      expect(send.parentElement).toHaveClass('items-end')
    })
  })
})

describe('ChatMessagesPanel scroll position (cybond-specs#50)', () => {
  const SCROLL_HEIGHT = 1000
  const CLIENT_HEIGHT = 400
  const BOTTOM = SCROLL_HEIGHT - CLIENT_HEIGHT
  const props = {
    input: '',
    setInput: () => {},
    handleSubmit: () => {},
    isLoading: false,
    append: () => {},
  }
  const JUMP = { name: 'Jump to latest message' }
  const history = [textMessage('1', 'user', 'hi'), textMessage('2', 'assistant', 'hello')]
  const grown = [history[0]!, textMessage('2', 'assistant', 'hello there')]
  const originalScrollIntoView = Element.prototype.scrollIntoView
  let scrollSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    scrollSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollSpy as unknown as Element['scrollIntoView']
  })

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView
    vi.unstubAllGlobals()
  })

  function scrollTo(top: number): void {
    const log = screen.getByTestId('chat-scroll')
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: SCROLL_HEIGHT })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: CLIENT_HEIGHT })
    Object.defineProperty(log, 'scrollTop', { configurable: true, value: top })
    fireEvent.scroll(log)
  }

  function renderAtBottom(): ReturnType<typeof render> {
    const view = render(<ChatMessagesPanel messages={history} {...props} />)
    scrollTo(BOTTOM)
    scrollSpy.mockClear()
    return view
  }

  it('follows new content while at the bottom, with no jump button', () => {
    const view = renderAtBottom()
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
  })

  it('names the jump button in a tooltip on hover', async () => {
    const user = userEvent.setup()
    renderAtBottom()
    scrollTo(0)
    await user.hover(screen.getByRole('button', JUMP))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Jump to latest message')
  })

  // The browser's own shift for a card growing above the view fights the smooth
  // scroll to the end, and the drop after it reads as the person moving up.
  it('lets the browser hold the view in place only while the person is scrolled up', () => {
    renderAtBottom()
    const log = screen.getByTestId('chat-scroll')
    expect(log).toHaveClass('[overflow-anchor:none]')
    scrollTo(100)
    expect(log).not.toHaveClass('[overflow-anchor:none]')
    scrollTo(BOTTOM)
    expect(log).toHaveClass('[overflow-anchor:none]')
  })

  it('names the log, which takes focus after a jump', () => {
    renderAtBottom()
    expect(screen.getByRole('region', { name: 'Chat messages' })).toBe(
      screen.getByTestId('chat-scroll'),
    )
  })

  it('is a Tab stop, so a keyboard can scroll it', () => {
    renderAtBottom()
    expect(screen.getByTestId('chat-scroll')).toHaveAttribute('tabindex', '0')
  })

  // Content that shrinks can leave the person at the end with no scroll event.
  it('drops the jump button once the content shrinks to the end', async () => {
    const view = renderAtBottom()
    scrollTo(100)
    const log = screen.getByTestId('chat-scroll')
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 500 })
    view.rerender(<ChatMessagesPanel messages={[history[0]!]} {...props} />)
    await waitFor(() => expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument())
  })

  // A taller window or an expanded popup can fit the content with no scroll event.
  it('drops the jump button once a resize brings the end into view', () => {
    let onResize: (() => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          onResize = callback
        }
        observe(): void {}
        disconnect(): void {}
      },
    )
    renderAtBottom()
    scrollTo(100)
    expect(screen.getByRole('button', JUMP)).toBeInTheDocument()
    const log = screen.getByTestId('chat-scroll')
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 900 })
    act(() => onResize!())
    expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
  })

  it('keeps the jump button when content changes above a position still scrolled up', async () => {
    const view = renderAtBottom()
    scrollTo(100)
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    await act(async () => {})
    expect(screen.getByRole('button', JUMP)).toBeInTheDocument()
  })

  it('keeps following within the near-bottom threshold', () => {
    const view = renderAtBottom()
    scrollTo(BOTTOM - 40)
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
  })

  it('leaves the position alone once scrolled up, and offers a jump button', () => {
    const view = renderAtBottom()
    scrollTo(100)
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    expect(scrollSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('button', JUMP)).toBeInTheDocument()
  })

  it('keeps following while a smooth scroll is still on its way down', () => {
    const view = render(<ChatMessagesPanel messages={history} {...props} />)
    scrollSpy.mockClear()
    // The animation reports positions short of the end, always moving down.
    scrollTo(100)
    scrollTo(300)
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
  })

  it('does not unfollow on downward movement short of the bottom', () => {
    render(<ChatMessagesPanel messages={history} {...props} />)
    scrollTo(100)
    scrollTo(300)
    expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
  })

  it('scrolls down for a new send of the person\u2019s own', () => {
    const view = renderAtBottom()
    scrollTo(100)
    view.rerender(
      <ChatMessagesPanel messages={[...history, textMessage('3', 'user', 'more')]} {...props} />,
    )
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
  })

  it('does not scroll down for the hidden confirm signal', () => {
    const view = renderAtBottom()
    scrollTo(100)
    const signal = textMessage('3', 'user', '[CONFIRMED] Standup')
    view.rerender(<ChatMessagesPanel messages={[...history, signal]} {...props} />)
    expect(scrollSpy).not.toHaveBeenCalled()
  })

  it('does not scroll down when a refused send is taken back', () => {
    const sent = textMessage('3', 'user', 'more')
    const view = render(<ChatMessagesPanel messages={[...history, sent]} {...props} />)
    scrollTo(BOTTOM)
    scrollTo(100)
    scrollSpy.mockClear()
    view.rerender(<ChatMessagesPanel messages={history} {...props} />)
    expect(scrollSpy).not.toHaveBeenCalled()
  })

  it('jumps to the latest message, then follows again and keeps focus', () => {
    const view = renderAtBottom()
    scrollTo(100)
    fireEvent.click(screen.getByRole('button', JUMP))
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth' })
    expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-scroll')).toHaveFocus()
    scrollSpy.mockClear()
    view.rerender(<ChatMessagesPanel messages={grown} {...props} />)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
  })

  it('jumps without animation under reduced motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    }))
    renderAtBottom()
    scrollTo(100)
    fireEvent.click(screen.getByRole('button', JUMP))
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto' })
  })

  it('has no axe violations with the jump button showing', async () => {
    const { container } = renderAtBottom()
    scrollTo(100)
    expect(screen.getByRole('button', JUMP)).toHaveAttribute('type', 'button')
    expect(await axe(container)).toHaveNoViolations()
  })

  // Cards load their day preview after the scroll, so the log's content grows
  // with no new message.
  describe('content that grows after the scroll', () => {
    const GROWTH = 500
    let resize: () => void
    let observed: Element[]

    beforeEach(() => {
      observed = []
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: () => void) {
            resize = () => act(() => callback())
          }
          observe(target: Element): void {
            observed.push(target)
          }
          disconnect(): void {}
        },
      )
    })

    function measure(name: 'scrollHeight' | 'clientHeight' | 'scrollTop', value: number): void {
      Object.defineProperty(screen.getByTestId('chat-scroll'), name, { configurable: true, value })
    }

    it('watches the messages themselves, not only the log box', () => {
      renderAtBottom()
      const log = screen.getByTestId('chat-scroll')
      const content = log.firstElementChild!
      expect(content).toContainElement(screen.getByText('hello'))
      expect(log.children).toHaveLength(1)
      expect(observed).toEqual([log, content])
    })

    it('keeps the end in view while following, with no jump button and no focus move', () => {
      renderAtBottom()
      const composer = screen.getByRole('textbox', { name: 'Message Cy' })
      composer.focus()
      measure('scrollHeight', SCROLL_HEIGHT + GROWTH)
      resize()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth' })
      expect(screen.queryByRole('button', JUMP)).not.toBeInTheDocument()
      expect(composer).toHaveFocus()
    })

    it('catches up when the growth lands while a scroll is still on its way down', () => {
      render(<ChatMessagesPanel messages={history} {...props} />)
      scrollTo(100)
      scrollTo(300)
      scrollSpy.mockClear()
      measure('scrollHeight', SCROLL_HEIGHT + GROWTH)
      resize()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })

    it('keeps the end in view when the log box gets shorter', () => {
      renderAtBottom()
      measure('clientHeight', CLIENT_HEIGHT - 100)
      resize()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })

    it('follows without animation under reduced motion', () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
      }))
      renderAtBottom()
      measure('scrollHeight', SCROLL_HEIGHT + GROWTH)
      resize()
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto' })
    })

    it('does not scroll while the end is already in view', () => {
      renderAtBottom()
      resize()
      // A fraction of a pixel short is the end too (a zoomed phone).
      measure('scrollTop', BOTTOM - 0.5)
      resize()
      expect(scrollSpy).not.toHaveBeenCalled()
    })

    it('never moves a person who has scrolled up, and keeps the button', () => {
      renderAtBottom()
      scrollTo(100)
      measure('scrollHeight', SCROLL_HEIGHT + GROWTH)
      resize()
      expect(scrollSpy).not.toHaveBeenCalled()
      expect(screen.getByRole('button', JUMP)).toBeInTheDocument()
    })

    it('leaves an upward move alone before its scroll event has arrived', () => {
      renderAtBottom()
      measure('scrollHeight', SCROLL_HEIGHT + GROWTH)
      measure('scrollTop', 100)
      resize()
      expect(scrollSpy).not.toHaveBeenCalled()
    })
  })

  it('draws no bubble for the confirm signal, live or replayed', () => {
    const signal = textMessage('3', 'user', '[CONFIRMED] Standup')
    const deny = textMessage('4', 'user', '[DENY] reason: late')
    render(<ChatMessagesPanel messages={[...history, signal, deny]} {...props} />)
    expect(screen.queryByText(/\[CONFIRMED\]/)).not.toBeInTheDocument()
    // A denial keeps its bubble, read as plain words (cybond-specs#52).
    expect(screen.getByText(/^Declined\s+Reason: late$/)).toBeInTheDocument()
  })
})
