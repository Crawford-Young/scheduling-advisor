import { API_ROUTES } from '@/lib/api-v1/contract'
import { refusalResponse, serveQuery, serveWrite, writtenResponse } from '@/server/api-v1/endpoint'
import { createAppChatFor, getAppChatFor, listAppChatsFor } from '@/server/core/app-chats'

// The list, the start and the read of a chat with Cy ("Chats" in
// docs/agents/api-v1.md).

export function getChats(req: Request): Promise<Response> {
  return serveQuery(req, API_ROUTES.getChats, (userId) => listAppChatsFor(userId))
}

export function postChat(req: Request): Promise<Response> {
  const route = API_ROUTES.createChat
  return serveWrite(req, route.body, async (userId, body) => {
    const result = await createAppChatFor(userId, body)
    return 'data' in result ? writtenResponse(route, result.data) : refusalResponse(result)
  })
}

export function getChat(req: Request, chatId: string): Promise<Response> {
  return serveQuery(req, API_ROUTES.getChat, (userId) => getAppChatFor(userId, chatId))
}
