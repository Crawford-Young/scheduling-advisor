import { UNTRUSTED_CONTENT_NOTICE } from '@/lib/mcp/untrusted-content'

// The byte budget of one MCP tool answer (#304, docs/agents/mcp-core.md).
// Pure: no db, no auth, no server imports.
//
// A successful answer carries its data twice, as the MCP spec the SDK
// implements (2025-11-25, Tools, "Structured Content") asks: "a tool that
// returns structured content SHOULD also return the serialized JSON in a
// TextContent block". The text block is the notice, a blank line, then the
// same JSON, so it is always the larger of the two: an answer whose text
// block fits the budget has structured content that fits it too.

/** The most UTF-8 bytes one serialization of a tool answer may hold. */
export const ANSWER_BYTE_BUDGET = 262_144

/** The text block of a successful answer: the notice, a blank line, then `data` as JSON. */
export function answerText(data: unknown): string {
  return `${UNTRUSTED_CONTENT_NOTICE}\n\n${JSON.stringify(data)}`
}

/** Whether `data` can go out: its text block, and so its JSON, within `ANSWER_BYTE_BUDGET`. */
export function answerFits(data: unknown): boolean {
  return Buffer.byteLength(answerText(data), 'utf8') <= ANSWER_BYTE_BUDGET
}
