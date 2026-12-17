import { APICallError } from 'ai'

// What the chat route streams to the browser when a turn fails (#335). Fixed
// and plain, so no provider or internal error text ever reaches the client;
// the route logs the real error server-side.
export const CHAT_STREAM_ERROR_MESSAGE = "Cy couldn't respond."

/**
 * Whether a chat error is the connection failing on the way (cybond-specs#48
 * review): neither an HTTP answer nor the error the route streams, whose turn
 * has ended. The browser cannot tell a POST that never left from one whose
 * answer was lost, so the turn may still be running on the server.
 */
export function isConnectionLost(error: Error): boolean {
  return !APICallError.isInstance(error) && error.message !== CHAT_STREAM_ERROR_MESSAGE
}
