import { z } from 'zod'
import {
  API_ROUTES,
  chatPathIdSchema,
  type AnsweredChatCard,
  type ApiErrorCode,
} from '@/lib/api-v1/contract'
import { deniedParts, denyLine, measureCardSummary } from '@/lib/chat/card-signal'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { cardsFromTool, declinedCard } from '@/server/api-v1/chat-cards'
import { busyRefusal, wordedEntry } from '@/server/api-v1/chat-confirm'
import { withOverlapNote } from '@/server/api-v1/chat-overlaps'
import { endLine, turnLines, type DrawCards } from '@/server/api-v1/chat-stream'
import { apiError, invalidRequest, serveWrite } from '@/server/api-v1/endpoint'
import { runChatTurn, type ChatTurnOutcome } from '@/server/chat-turn'
import { readTurnEvents } from '@/server/chat-turn-answer'
import { readsOn24hClock, storedTimeZone } from '@/server/core/read-rows'
import { NO_STORE_HEADERS } from '@/server/oauth/http'
import { readStoredTurnText } from '@/server/queries/chat-turns'

// The routes of the phone app that run a turn of Cy (docs/agents/api-v1.md,
// "Chats"). The turn itself, with its limits, dedupe and charge, is the shared
// one (`runChatTurn`); here is only what the app sends and reads.

interface AppTurn {
  readonly userId: string
  readonly chatId: string
  /** The message, or the card, the turn is stored under. */
  readonly id: string
  readonly text: string
  readonly retry: boolean | undefined
  readonly timeZone: string | undefined
  readonly startedAt: number
}

/** The limit of the website's chat: refused when it cannot be checked. */
function turnLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(userId, { failClosed: true })
}

function streamed(body: BodyInit): Response {
  return new Response(body, {
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': API_ROUTES.sendChatMessage.stream,
      // No proxy holds the lines back.
      'X-Accel-Buffering': 'no',
    },
  })
}

function refusalOf(
  outcome: Exclude<ChatTurnOutcome, { readonly kind: 'recorded' | 'running' }>,
  chatId: string,
): ApiErrorCode {
  switch (outcome.kind) {
    case 'no_user':
      return 'unauthorized'
    case 'walk_through':
      return 'website_only'
    case 'busy':
      return busyRefusal(outcome.inFlight, chatId)
    default:
      return outcome.kind
  }
}

async function answerTurn(turn: AppTurn): Promise<Response> {
  const { userId, id, text, retry, startedAt } = turn
  const chat = chatPathIdSchema.safeParse(turn.chatId)
  if (!chat.success) return apiError('not_found')
  let zone: Promise<string> | undefined
  const readTimeZone = (): Promise<string> =>
    (zone ??= turn.timeZone === undefined ? storedTimeZone(userId) : Promise.resolve(turn.timeZone))
  const outcome = await runChatTurn({
    userId,
    request: {
      messages: [{ role: 'user', content: text, id }],
      conversationId: chat.data,
      ...(retry === true && { trigger: 'regenerate-message' as const }),
    },
    requestStartedAt: startedAt,
    readTimeZone,
    refuseWalkThrough: true,
    recordsCardLines: true,
  })
  if (outcome.kind === 'recorded') return streamed(endLine('done'))
  if (outcome.kind !== 'running') return apiError(refusalOf(outcome, chat.data))
  let clockRead: Promise<boolean> | undefined
  const draw: DrawCards = async ({ toolName, output }) => {
    // Only how a time is written: the turn is stored and paid for either way.
    clockRead ??= readsOn24hClock(userId).catch((error: unknown) => {
      logger.error({ errorName: errorName(unwrapQueryError(error)) }, 'Failed to read the clock')
      return false
    })
    const [timeZone, use24h] = await Promise.all([readTimeZone(), clockRead])
    const clock = { now: new Date(startedAt), use24h }
    const cards = cardsFromTool({ toolName, output, timeZone, clock })
    return Promise.all(cards.map((card) => withOverlapNote(userId, card)))
  }
  return streamed(turnLines(readTurnEvents(outcome.turn), draw))
}

/** The text stored under `id`, which a retry answers whatever text it sends; null when none is. */
async function storedText(userId: string, chatId: string, id: string): Promise<string | null> {
  const chat = chatPathIdSchema.safeParse(chatId)
  return chat.success ? readStoredTurnText(userId, chat.data, id) : null
}

/** `POST /chats/{chatId}/messages` */
export function sendChatMessage(req: Request, chatId: string): Promise<Response> {
  const startedAt = Date.now()
  return serveWrite(
    req,
    API_ROUTES.sendChatMessage.body,
    async (userId, { id, text, retry, timeZone }) => {
      const stored = retry === true ? await storedText(userId, chatId, id) : null
      return answerTurn({ userId, chatId, id, text: stored ?? text, retry, timeZone, startedAt })
    },
    turnLimit,
  )
}

/** What a declined card was, in the words its line keeps; null when it is no such card. */
async function declinedSummary(userId: string, card: AnsweredChatCard): Promise<string | null> {
  const declined = declinedCard(card)
  if (declined === null) return null
  if ('summary' in declined) return declined.summary
  // Only the measure words its entry: one that is gone is declined with no words.
  const worded = await wordedEntry(userId, declined.entry)
  return typeof worded === 'string' ? '' : measureCardSummary(worded, false)
}

const UNREADABLE_CARD = new z.ZodError([
  { code: 'custom', path: ['card', 'proposal'], message: 'Not a card of its kind', input: null },
])

/** `POST /chats/{chatId}/cards/decline` */
export function declineChatCard(req: Request, chatId: string): Promise<Response> {
  const startedAt = Date.now()
  return serveWrite(
    req,
    API_ROUTES.declineChatCard.body,
    async (userId, { card, reason, retry, timeZone }) => {
      const { id } = card
      const stored = retry === true ? await storedText(userId, chatId, id) : null
      // Stored as something else than a decline: the card was confirmed.
      if (stored !== null && deniedParts(stored) === null) return apiError('already_stored')
      const summary = stored === null ? await declinedSummary(userId, card) : ''
      if (summary === null) return invalidRequest(UNREADABLE_CARD)
      const text = stored ?? denyLine(summary, reason ?? '')
      return answerTurn({ userId, chatId, id, text, retry, timeZone, startedAt })
    },
    turnLimit,
  )
}
