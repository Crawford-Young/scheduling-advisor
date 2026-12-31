/** The chats with Cy, from the API or from the demo. */
import type {
  CardOutcome,
  Chat,
  ChatCard,
  ChatListItem,
  Ending,
  StreamLine,
} from '@/pure/chat-types'

import type { ApiResult } from './source'

export interface SendMessageRequest {
  /** Made once per message, and the same when it is sent again. */
  readonly id: string
  readonly text: string
  /** To have a message answered that the server holds already. */
  readonly retry?: true
  readonly timeZone: string
}

export interface AnsweredCard {
  readonly id: string
  readonly kind: Exclude<ChatCard['kind'], 'other'>
  /** As it came. */
  readonly proposal: Readonly<Record<string, unknown>>
}

export interface DeclineCardRequest {
  readonly card: AnsweredCard
  readonly timeZone: string
}

/** `lost`: the connection went before the end. The server goes on writing, so read the chat. */
export type StreamEnd = Ending | 'lost'

/** What a reply brings before it ends. */
export type ReplyLine = Exclude<StreamLine, { readonly type: 'end' }>

/** No call throws. A call with `onLine` answers once the reply has ended. */
export interface CySource {
  getChats(): Promise<ApiResult<{ readonly chats: readonly ChatListItem[] }>>
  createChat(chatId: string): Promise<ApiResult<{ readonly chat: ChatListItem }>>
  getChat(chatId: string): Promise<ApiResult<Chat>>
  sendMessage(
    chatId: string,
    request: SendMessageRequest,
    onLine: (line: ReplyLine) => void,
  ): Promise<ApiResult<StreamEnd>>
  confirmCard(chatId: string, card: AnsweredCard): Promise<ApiResult<CardOutcome>>
  declineCard(chatId: string, request: DeclineCardRequest): Promise<ApiResult<StreamEnd>>
}

/** As `createLiveSource`: once the sign-in is over, not one more line reaches anybody. */
export function createLiveCy(
  client: CySource,
  isOpen: () => boolean,
  whileOpen: <T>(call: () => Promise<ApiResult<T>>) => Promise<ApiResult<T>>,
): CySource {
  return {
    getChats: () => whileOpen(() => client.getChats()),
    createChat: (chatId) => whileOpen(() => client.createChat(chatId)),
    getChat: (chatId) => whileOpen(() => client.getChat(chatId)),
    sendMessage: (chatId, request, onLine) =>
      whileOpen(() =>
        client.sendMessage(chatId, request, (line) => {
          if (isOpen()) onLine(line)
        }),
      ),
    confirmCard: (chatId, card) => whileOpen(() => client.confirmCard(chatId, card)),
    declineCard: (chatId, request) => whileOpen(() => client.declineCard(chatId, request)),
  }
}
