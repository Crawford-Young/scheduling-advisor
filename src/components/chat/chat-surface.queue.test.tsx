import * as React from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatSurface } from './chat-surface'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'

// cybond-specs#50: the card-line queue's timing against the real useChat, with a
// stand-in panel that can append or submit at an exact commit. React's act would
// flush those commits together, so this file renders without it.

interface PanelProps {
  readonly append: (message: { role: 'user'; content: string }) => void
  readonly input: string
  readonly setInput: (value: string) => void
  readonly handleSubmit: (e?: React.FormEvent) => void
}

let panel: PanelProps | undefined
// The commit, counted from mount, in which the panel appends LATE.
let lateAt = -1
let commits = 0
let lateSent = false

function Panel(props: PanelProps): null {
  React.useLayoutEffect(() => {
    panel = props
    commits += 1
    if (lateSent || commits !== lateAt) return
    lateSent = true
    props.append({ role: 'user', content: 'LATE' })
  })
  return null
}

vi.mock('@/components/chat/chat-messages-panel', () => ({ ChatMessagesPanel: Panel }))
vi.mock('@/server/actions/tokens', () => ({ getTokenBalanceAction: vi.fn(async () => 50) }))
vi.mock('@/server/actions/conversations', () => ({ setConversationTitle: vi.fn(async () => {}) }))

const wait = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Turn {
  readonly content: string
  readonly end: (failed?: boolean) => void
}

let turns: Turn[] = []
let conflicts: string[] = []

// The route's per-user turn lock: a POST while a turn runs is refused with 409.
function stubRoute(): void {
  let locked = false
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const content = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[0]!
      .content
    if (locked) {
      conflicts.push(content)
      return new Response('{"error":"turn_in_flight","here":true}', { status: 409 })
    }
    locked = true
    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const send = (part: object): void =>
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(part)}\n\n`))
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        send({ type: 'start' })
      },
    })
    turns.push({
      content,
      end: (failed = false) => {
        locked = false
        if (failed) send({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE })
        else send({ type: 'finish', finishReason: 'stop' })
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
}

const sent = (): string[] => turns.map((t) => t.content)
const line = (content: string): void => panel!.append({ role: 'user', content })

describe('ChatSurface card-line queue timing', () => {
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const wasActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  let root: Root

  beforeEach(async () => {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false
    panel = undefined
    lateAt = -1
    commits = 0
    lateSent = false
    turns = []
    conflicts = []
    stubRoute()
    root = createRoot(document.createElement('div'))
    root.render(
      <ChatSurface
        conversation={{ id: 'conv-1', title: 'Plan' }}
        initialMessages={[]}
        initialTokenBalance={50}
      />,
    )
    await wait()
  })

  afterEach(async () => {
    // Unmount while the stub still answers: lines still held go out on unmount.
    root.unmount()
    await wait()
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = wasActEnvironment
    vi.unstubAllGlobals()
  })

  // A line appended in the commit that ends a turn, before the effect that
  // sends the next held line has run, is kept behind it.
  it.each([1, 2, 3])('keeps a line appended %i commits after a turn ends', async (k) => {
    line('first')
    await wait()
    line('HELD')
    await wait()
    lateAt = commits + k
    turns[0]!.end()
    await wait(200)
    turns[1]?.end()
    await wait(200)
    turns[2]?.end()
    await wait(200)
    expect(lateSent).toBe(true)
    expect(sent()).toEqual(['first', 'HELD', 'LATE'])
    expect(conflicts).toEqual([])
  })

  // The frame where a held line has just gone out but useChat has not yet
  // said it is submitting: Enter there must not POST a second turn.
  it('does not send a typed message in the frame a held line goes out', async () => {
    panel!.setInput('typed')
    await wait()
    flushSync(() => line('first'))
    void panel!.handleSubmit()
    await wait(200)
    expect(sent()).toEqual(['first'])
    expect(conflicts).toEqual([])
    expect(panel!.input).toBe('typed')
  })
  // The popup's first send creates its conversation before anything is on the
  // wire, and nothing has rendered it yet: a line appended in that same frame
  // was not pressed with nothing running, so it must not skip the turn's Retry.
  it('keeps a line appended before the lazy create renders behind a failed turn', async () => {
    root.render(
      <ChatSurface
        key="lazy"
        conversation={null}
        initialMessages={[]}
        initialTokenBalance={50}
        onEnsureConversation={async () => ({ id: 'conv-1' })}
      />,
    )
    await wait()
    panel!.setInput('typed')
    await wait()
    void panel!.handleSubmit()
    line('first')
    await wait(200)
    expect(sent()).toEqual(['typed'])
    turns[0]!.end(true)
    await wait(200)
    expect(sent()).toEqual(['typed'])
  })
})
