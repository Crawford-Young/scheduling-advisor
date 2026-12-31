import type { NextRequest } from 'next/server'
import { auth } from '@/auth'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { createUIMessageStreamResponse, toUIMessageStream, type UIMessageChunk } from 'ai'
import { chatRequestSchema } from '@/lib/schemas/chat'
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE } from '@/lib/chat/stream-error'
import { CUT_OFF_METADATA } from '@/lib/chat/cut-off'
import { STOPPED_EARLY_METADATA } from '@/lib/chat/turn-ending'
import {
  HTTP_CONFLICT,
  MESSAGE_STORED_BODY,
  REPLY_ANSWERED_BODY,
  turnInFlightBody,
} from '@/lib/chat/turn-in-flight'
import { safeLogStreamError } from '@/server/chat-stream-log'
import { runChatTurn } from '@/server/chat-turn'
import { watchTurn } from '@/server/chat-turn-answer'
import type { RunningTurn, StreamPart } from '@/server/chat-turn-run'
import { getViewerTimeZone } from '@/server/viewer-zone'

// #48: a turn outlives its request, so the function's limit is pinned here,
// not left to the platform default; the turn's deadline (CHAT_TURN_DEADLINE_MS,
// 270 s, also counted from the start of the request, #883) fits inside it with
// room for the settle. A segment config value must be a literal.
export const maxDuration = 300

const INSUFFICIENT_TOKENS_ERROR = 'insufficient_tokens'
const HTTP_PAYMENT_REQUIRED = 402
// The error part of a reply the output cap cut with nothing to show: the one
// error whose line differs, so onError knows it by identity.
const REPLY_TOO_LARGE_ERROR = new Error('chat reply cut by the output cap')

// A recorded card line's whole answer: a turn that ends with nothing to show,
// which the browser's useChat settles as a finished turn with no reply.
function recordedLineStream(): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start' })
      controller.enqueue({ type: 'finish', finishReason: 'stop' })
      controller.close()
    },
  })
}

// The running turn as the browser's useChat reads it.
function turnResponse(turn: RunningTurn): Response {
  const watch = watchTurn(turn)
  let stoppedEarly = false
  let sentCut = false
  // A turn cut short, by its deadline or by the model's connection lost: the
  // page that sent it shows what a reload shows. useChat reads nothing after
  // an error part, and the SDK sends a part's metadata after the part, so the
  // cut-off metadata rides on a raw part, which sends nothing itself (#897).
  const sendCut = (controller: TransformStreamDefaultController<StreamPart>): void => {
    sentCut = true
    controller.enqueue({ type: 'raw', rawValue: null })
  }
  const toClient: Transformer<StreamPart, StreamPart> = {
    // A cut-off turn ends with a plain finish part, which useChat would show
    // as a complete answer; an error part ahead of it makes the client drop
    // the partial reply and offer Retry, as the server stores none of it. A
    // turn its deadline cut ends with an abort part, which useChat ignores
    // altogether, so it gets the same error part (#48 review).
    // #883: the browser offers Retry on an error part, so every one, the
    // stream's own included, waits until the turn has ended and freed the
    // lock: a Retry sent sooner would meet the lock and be told Cy is still
    // answering. The turn ends from the other reader, which this one never
    // holds up, so the wait ends with the settle; it is bounded all the same
    // (#898, ERROR_PART_WAIT_MS), so a turn whose end hangs cannot hold the
    // browser's Retry to the function's limit. A turn whose last step was cut
    // by the cap or said nothing, with no card and no write, gets an error
    // part too (cybond-specs#60): useChat would show its partial reply as
    // complete, with no Retry. A capped one has its own line, that the reply
    // was too large. One that wrote ends with the stopped-early
    // metadata on its finish part instead. Other parts pass straight through.
    async transform(part, controller) {
      const end = await watch.see(part)
      if (end?.cause === 'interrupted') {
        sendCut(controller)
        controller.enqueue({ type: 'error', error: new Error('chat stream cut off') })
      } else if (end?.cause === 'unanswered') {
        controller.enqueue({ type: 'error', error: new Error('chat reply blank or cut short') })
      } else if (end?.cause === 'capped') {
        controller.enqueue({ type: 'error', error: REPLY_TOO_LARGE_ERROR })
      } else if (end?.cause === 'finish') {
        stoppedEarly = watch.stoppedEarly()
      } else if (end?.cause === 'deadline') {
        sendCut(controller)
        controller.enqueue({ type: 'error', error: new Error('chat turn deadline passed') })
      } else if (end?.how === 'cut_off') {
        sendCut(controller)
      }
      controller.enqueue(part)
    },
  }
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: turn.read().pipeThrough(new TransformStream<StreamPart, StreamPart>(toClient)),
      // cybond-specs#60: a turn that wrote and then stopped early says so.
      // One cut short says that, for the page that sent it (#897).
      messageMetadata: ({ part }) => {
        if (part.type === 'raw' && sentCut) return CUT_OFF_METADATA
        return part.type === 'finish' && stoppedEarly ? STOPPED_EARLY_METADATA : undefined
      },
      // The error is logged here by name only, through the guard (#524); the
      // browser gets only a fixed plain line, its own for a capped reply.
      onError: (error) => {
        safeLogStreamError('chat stream error', error)
        return error === REPLY_TOO_LARGE_ERROR ? CHAT_TOO_LARGE_MESSAGE : CHAT_STREAM_ERROR_MESSAGE
      },
    }),
  })
}

export async function POST(req: NextRequest): Promise<Response> {
  // The turn deadline counts from here, as maxDuration does (#883).
  const requestStartedAt = Date.now()
  const session = await auth()
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Fail CLOSED: this route spends model credits, so no limiter means no run.
  // Checked BEFORE the body parse on purpose (#383): a malformed body still pays a slot.
  const limit = await checkRateLimit(session.user.id, { failClosed: true })
  if (limit === 'unavailable') {
    return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
  }
  if (limit === 'limited') {
    return Response.json({ error: 'Rate limited' }, { status: 429 })
  }

  // A body that is not JSON is the caller's mistake: a 400 like any other
  // invalid request, not a 500 (#425).
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid request' }, { status: 400 })
  }
  const parseResult = chatRequestSchema.safeParse(body)
  if (!parseResult.success) {
    return Response.json({ error: 'Invalid request' }, { status: 400 })
  }
  const { conversationId } = parseResult.data

  // The turn itself is shared by every caller (src/server/chat-turn.ts): this
  // route adds the session above, the viewer's zone (tz cookie, UTC fallback)
  // and the answers below.
  const outcome = await runChatTurn({
    userId: session.user.id,
    request: parseResult.data,
    requestStartedAt,
    readTimeZone: getViewerTimeZone,
  })
  switch (outcome.kind) {
    case 'no_user':
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    case 'busy':
      return Response.json(turnInFlightBody(outcome.inFlight, conversationId), {
        status: HTTP_CONFLICT,
      })
    case 'unavailable':
      return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 })
    case 'out_of_tokens':
      return Response.json({ error: INSUFFICIENT_TOKENS_ERROR }, { status: HTTP_PAYMENT_REQUIRED })
    case 'already_answered':
      return Response.json(REPLY_ANSWERED_BODY, { status: HTTP_CONFLICT })
    case 'already_stored':
      return Response.json(MESSAGE_STORED_BODY, { status: HTTP_CONFLICT })
    case 'recorded':
      return createUIMessageStreamResponse({ stream: recordedLineStream() })
    case 'running':
      return turnResponse(outcome.turn)
    // Walk-throughs run here, so `walk_through` never comes back.
    default:
      return Response.json({ error: 'Not found' }, { status: 403 })
  }
}
