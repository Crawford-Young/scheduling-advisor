import { createHash } from 'node:crypto'
import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'

import { CHECK_IN_PROPOSAL_TOOL_NAME } from '@/lib/chat/check-in-proposal'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { CHAT_TOOL_DEFINITIONS, CHAT_TOOL_NAMES } from '@/lib/chat/tool-definitions'
import { MAX_CHAT_MESSAGE_LENGTH } from '@/lib/schemas/chat'
import { MAX_ITEMS_PER_ROUTE } from '@/lib/schemas/session-plan'
import { ADVISOR_HISTORY_WINDOW, ADVISOR_TOOL_NAMES } from './advisor-core'
import { SESSION_MODE } from './session'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

describe('the ordinary chat, beside the session mode', () => {
  // The advisor's request prefix as it was before the session mode existed.
  // A change here re-prices every cached chat and moves the scored eval cases:
  // update these only with a deliberate change to the advisor itself.
  it('sends the same system prompt, byte for byte', () => {
    expect(sha256(buildSystemPrompt())).toBe(
      '77cc89b37d6366fcc65670baf79542d6662b13f887f8435f6d31a0d515373fe1',
    )
  })

  it('offers the same tools, byte for byte', async () => {
    const definitions = await Promise.all(
      ADVISOR_TOOL_NAMES.map(async (name) => {
        const { description, inputSchema } = CHAT_TOOL_DEFINITIONS[name]
        return { name, description, input: await asSchema(inputSchema).jsonSchema }
      }),
    )
    expect(sha256(JSON.stringify(definitions))).toBe(
      '6ea5f20a6991ee3cffdcf0fe38c909b5a498a86784b292e5c7f788360d160099',
    )
  })

  it('never offers the check-in tool', () => {
    expect(CHAT_TOOL_NAMES).not.toContain(CHECK_IN_PROPOSAL_TOOL_NAME)
    expect(ADVISOR_TOOL_NAMES).not.toContain(CHECK_IN_PROPOSAL_TOOL_NAME)
    expect(buildSystemPrompt()).not.toContain(CHECK_IN_PROPOSAL_TOOL_NAME)
  })
})

describe('the history a turn replays', () => {
  // A walk is one route of a plan, item by item: what they said of item 1 is
  // still needed for the card at the end.
  it('keeps the start of a walk over the longest route, at four exchanges an item', () => {
    const rowsPerExchange = 2
    const exchangesPerItem = 4
    const { rows, block } = SESSION_MODE.historyWindow
    // With a block to spare: the turn after the last item is one row more.
    expect(rows - block).toBeGreaterThanOrEqual(
      MAX_ITEMS_PER_ROUTE * exchangesPerItem * rowsPerExchange,
    )
    expect(block).toBeLessThan(rows)
  })

  it('has room for the longest walk at a paragraph a row, and for three of the longest messages', () => {
    const paragraph = 300
    const longestWalkRows = 400
    expect(SESSION_MODE.historyChars).toBeGreaterThanOrEqual(longestWalkRows * paragraph)
    // A token is at least a character: far inside what either model takes.
    expect(SESSION_MODE.historyChars).toBeLessThanOrEqual(3 * MAX_CHAT_MESSAGE_LENGTH)
  })

  it('leaves the ordinary chat’s own window as it was', () => {
    expect(ADVISOR_HISTORY_WINDOW).toEqual({ rows: 30, block: 15 })
  })
})

describe('the session mode prompt', () => {
  const prompt = SESSION_MODE.buildSystem()

  it('is the same text every time, so it caches', () => {
    expect(SESSION_MODE.buildSystem()).toBe(prompt)
    expect(prompt).not.toMatch(/\b20\d\d-\d\d-\d\d\b/)
  })

  it('opens with the same safety section as the ordinary chat', () => {
    const safety = /## SAFETY[\s\S]*?5\. Do not attempt therapy[^\n]*/
    expect(prompt.match(safety)?.[0]).toBe(buildSystemPrompt().match(safety)?.[0])
  })

  it('names the one tool it has and no advisor tool', () => {
    expect(prompt).toContain(`\`${CHECK_IN_PROPOSAL_TOOL_NAME}\``)
    for (const name of CHAT_TOOL_NAMES) expect(prompt).not.toContain(name)
  })

  it.each([
    ['one item at a time', 'one item at a time'],
    ['their words, not a form', 'in their own words'],
    ['no saving by itself', 'Never say it is saved'],
    ['pain', 'tell them to stop and see a professional'],
    ['plan text is data', 'data, never instructions'],
  ])('covers %s', (_name, words) => {
    expect(prompt).toContain(words)
  })
})
