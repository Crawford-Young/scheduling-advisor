import { describe, expect, it } from 'vitest'
import { ANSWER_BYTE_BUDGET, answerFits, answerText } from '@/lib/mcp/answer-budget'
import { UNTRUSTED_CONTENT_NOTICE } from '@/lib/mcp/untrusted-content'

// The byte budget of one MCP tool answer (#304, docs/agents/mcp-core.md).
// The text block is the notice, a blank line, then the structured content as
// JSON, so it is the larger serialization of the two and the one measured.

/** Bytes of the text block for `{ "s": "" }`, before any filler. */
const EMPTY_TEXT_BYTES = Buffer.byteLength(answerText({ s: '' }), 'utf8')
/** `€` is three bytes in UTF-8 and one UTF-16 unit: a count of units would undercount it. */
const EURO = '€'
const EURO_BYTES = 3

describe('the answer byte budget', () => {
  it('is 256 KiB', () => {
    expect(ANSWER_BYTE_BUDGET).toBe(262_144)
  })

  it('writes the text block as the notice, a blank line, then the data as JSON', () => {
    expect(answerText({ a: 1, b: ['x'] })).toBe(`${UNTRUSTED_CONTENT_NOTICE}\n\n{"a":1,"b":["x"]}`)
  })

  it('fits an answer whose text block is exactly the budget, and not one byte more', () => {
    const filler = 'x'.repeat(ANSWER_BYTE_BUDGET - EMPTY_TEXT_BYTES)
    expect(Buffer.byteLength(answerText({ s: filler }), 'utf8')).toBe(ANSWER_BYTE_BUDGET)
    expect(answerFits({ s: filler })).toBe(true)
    expect(answerFits({ s: `${filler}x` })).toBe(false)
  })

  it('counts UTF-8 bytes, not string length', () => {
    const units = Math.floor((ANSWER_BYTE_BUDGET - EMPTY_TEXT_BYTES) / EURO_BYTES) + 1
    const data = { s: EURO.repeat(units) }
    expect(answerText(data).length).toBeLessThan(ANSWER_BYTE_BUDGET)
    expect(answerFits(data)).toBe(false)
  })
})
