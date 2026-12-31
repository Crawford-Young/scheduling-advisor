import { APICallError } from 'ai'

// What the chat route streams to the browser when a turn fails (#335). Fixed
// and plain, so no provider or internal error text ever reaches the client;
// the route logs the real error server-side.
export const CHAT_STREAM_ERROR_MESSAGE = "Cy couldn't respond."
// Streamed instead when the output cap cut a reply that showed and wrote
// nothing: the same request would be cut again, so its row offers no Retry.
export const CHAT_TOO_LARGE_MESSAGE =
  'That was too much for one answer. Ask for one part at a time.'
const STREAMED_MESSAGES: readonly string[] = [CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE]

/**
 * Whether a chat error is the connection failing on the way (cybond-specs#48
 * review): neither an HTTP answer nor an error the route streams, whose turn
 * has ended. The browser cannot tell a POST that never left from one whose
 * answer was lost, so the turn may still be running on the server.
 */
export function isConnectionLost(error: Error): boolean {
  return !APICallError.isInstance(error) && !STREAMED_MESSAGES.includes(error.message)
}
