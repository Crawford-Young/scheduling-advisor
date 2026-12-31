import { getChat } from '@/server/api-v1/chats'
import { refuseAllBut } from '@/server/api-v1/endpoint'

// GET /api/v1/chats/{chatId} (docs/agents/api-v1.md).

interface ChatRoute {
  readonly params: Promise<{ readonly chatId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function GET(req: Request, { params }: ChatRoute): Promise<Response> {
  return getChat(req, (await params).chatId)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
