import { getChats, postChat } from '@/server/api-v1/chats'
import { refuseAllBut } from '@/server/api-v1/endpoint'

// GET and POST /api/v1/chats (docs/agents/api-v1.md).

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function GET(req: Request): Promise<Response> {
  return getChats(req)
}

export function POST(req: Request): Promise<Response> {
  return postChat(req)
}

export const { PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET', 'POST')
