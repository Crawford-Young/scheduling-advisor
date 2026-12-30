import { describe, expect, it } from 'vitest'
import { storable, TEXT_RULE } from '@/lib/storable-text'
import * as mcp from '@/server/mcp/tool'

const CASES: readonly (readonly [name: string, text: string, answer: boolean])[] = [
  ['plain text', 'Felt easy', true],
  ['no text', '', true],
  ['a line break and a tab', 'one\n\ttwo', true],
  ['a whole surrogate pair', 'Easy \u{1f600}', true],
  ['U+0000', 'a\u0000b', false],
  ['a high surrogate alone', 'a\ud83d', false],
  ['a low surrogate alone', '\ude00a', false],
]

describe('storable', () => {
  it.each(CASES)('%s', (_name, text, answer) => {
    expect(storable(text)).toBe(answer)
  })

  it.each(CASES)('answers as the MCP tools do: %s', (_name, text) => {
    expect(mcp.storable(text)).toBe(storable(text))
  })

  it('words the rule as the MCP tools do', () => {
    expect(TEXT_RULE).toBe(mcp.TEXT_RULE)
  })
})
