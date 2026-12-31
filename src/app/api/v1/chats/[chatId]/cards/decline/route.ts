import { declineChatCard } from '@/server/api-v1/chat-turns'
import { refuseAllBut } from '@/server/api-v1/endpoint'

interface TurnRoute {
  readonly params: Promise<{ readonly chatId: string }>
}

/** As the website's chat: the turn may run this long (docs/agents/chat.md). */
export const maxDuration = 300

export async function POST(req: Request, { params }: TurnRoute): Promise<Response> {
  return declineChatCard(req, (await params).chatId)
}

export const { GET, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('POST')
