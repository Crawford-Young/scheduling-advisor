import type { Page } from '@playwright/test'

// Answers `/api/chat` with a UI-message stream, so a spec can put a Cy tool
// card on screen with no model call.

export type StreamChunk = Readonly<Record<string, unknown>>

/** What Cy says to every call after the one that carries the tool output. */
export const FOLLOW_UP_REPLY = 'Noted.'

const STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'x-vercel-ai-ui-message-stream': 'v1',
} as const

function streamBody(chunks: readonly StreamChunk[]): string {
  return [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('')
}

function textChunks(id: string, text: string): StreamChunk[] {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ]
}

/**
 * Answers the next `/api/chat` call with `toolName`'s `output` (plus
 * `replyText` when given) and every later call with plain text. A card's
 * confirm and deny each send a transcript line, which is a second call: the
 * returned array collects those later request bodies.
 */
export async function fakeToolReply(
  page: Page,
  toolName: string,
  output: StreamChunk,
  replyText?: string,
): Promise<string[]> {
  const followUps: string[] = []
  await page.route('**/api/chat', (route) => {
    followUps.push(route.request().postData() ?? '')
    return route.fulfill({
      status: 200,
      headers: STREAM_HEADERS,
      body: streamBody([
        { type: 'start' },
        ...textChunks('follow-up', FOLLOW_UP_REPLY),
        { type: 'finish' },
      ]),
    })
  })
  const toolCallId = `call-${toolName}`
  // Registered last, so it answers first, once.
  await page.route(
    '**/api/chat',
    (route) =>
      route.fulfill({
        status: 200,
        headers: STREAM_HEADERS,
        body: streamBody([
          { type: 'start' },
          { type: 'tool-input-available', toolCallId, toolName, input: {} },
          { type: 'tool-output-available', toolCallId, output },
          ...(replyText === undefined ? [] : textChunks('reply', replyText)),
          { type: 'finish' },
        ]),
      }),
    { times: 1 },
  )
  return followUps
}

/** The id the browser sends its next chat text with, for `recordChatExchange` to store. */
export async function nextTurnId(page: Page): Promise<string> {
  const request = await page.waitForRequest('**/api/chat')
  const { messages } = request.postDataJSON() as { readonly messages: readonly { id: string }[] }
  return messages.at(-1)!.id
}

/**
 * Keeps back the end of the first `/api/chat` reply for as long as its chat is
 * open: what came before it is on screen, and the reply is still running. Call
 * it before the first `goto`.
 */
export async function holdReplyEnd(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const send = window.fetch.bind(window)
    let held = false
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (held || !url.endsWith('/api/chat')) return send(input, init)
      held = true
      const reply = await send(input, init)
      const [start] = (await reply.text()).split('data: {"type":"finish"}')
      const body = new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode(start))
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
        },
      })
      return new Response(body, { status: reply.status, headers: reply.headers })
    }
  })
}
