// The AI SDK finish reasons the chat route and the chat panel both read
// (#347). Client-safe: it imports nothing, so the panel can value-import it
// without reaching server-only env.

/** The AI SDK's finish reason for an Anthropic `refusal` stop reason. */
export const REFUSED_FINISH_REASON = 'content-filter'
