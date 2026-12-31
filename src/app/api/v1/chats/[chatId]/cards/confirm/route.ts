import { confirmChatCards } from '@/server/api-v1/chat-confirm'
import { refuseAllBut } from '@/server/api-v1/endpoint'

interface CardsRoute {
  readonly params: Promise<{ readonly chatId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

/** `POST /api/v1/chats/{chatId}/cards/confirm`: saves the cards the person confirmed. */
export async function POST(req: Request, { params }: CardsRoute): Promise<Response> {
  return confirmChatCards(req, (await params).chatId)
}

export const { GET, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('POST')
