// What the chat route streams to the browser when a turn fails (#335). Fixed
// and plain, so no provider or internal error text ever reaches the client;
// the route logs the real error server-side.
export const CHAT_STREAM_ERROR_MESSAGE = "Cy couldn't respond."
