// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { asSchema } from 'ai'
import { z } from 'zod'
import { evalCaseSchema, loadCases, type EvalCase } from '../../../../evals/cy/case-schema'
import {
  buildEvalRequest,
  buildRecordOnlyTools,
  caseTurnRefs,
  estimateTokens,
  fingerprintPrefix,
  renderCaseContext,
  requestLayout,
  requestPrefixFingerprint,
} from '../../../../evals/cy/request'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { buildChatInstructions } from '@/lib/chat/request-parts'

const FIXTURES = path.resolve(__dirname, '../../../../evals/cy/fixtures')

const MINIMAL = {
  id: 'minimal',
  userTurn: 'Hello',
  context: { now: '2031-03-12T15:30:00.000Z', timeZone: 'UTC', credits: 10 },
  expect: { tools: 'none' },
}

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-cases-'))
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body)
  return dir
}

describe('evalCaseSchema', () => {
  it('fills the optional parts of a minimal case', () => {
    const parsed = evalCaseSchema.parse(MINIMAL)
    expect(parsed.history).toEqual([])
    expect(parsed.context.events).toEqual([])
    expect(parsed.expect.forbiddenTools).toEqual([])
  })

  it('rejects an unknown tool name, an unknown key and a bad zone', () => {
    expect(evalCaseSchema.safeParse({ ...MINIMAL, expect: { tools: ['nope'] } }).success).toBe(
      false,
    )
    expect(evalCaseSchema.safeParse({ ...MINIMAL, extra: 1 }).success).toBe(false)
    expect(
      evalCaseSchema.safeParse({
        ...MINIMAL,
        context: { ...MINIMAL.context, timeZone: 'Mars/Base' },
      }).success,
    ).toBe(false)
  })
})

describe('loadCases', () => {
  it('loads the synthetic fixtures, covering every sent tool and a plain reply', () => {
    const cases = loadCases(FIXTURES)
    expect(cases.length).toBeGreaterThanOrEqual(8)
    const expected = new Set(
      cases.flatMap(({ expect: { tools } }) => {
        if (tools === 'none') return []
        return Array.isArray(tools) ? tools : [...tools.required, ...tools.allowed]
      }),
    )
    for (const name of ADVISOR_TOOL_NAMES) expect(expected).toContain(name)
    expect(cases.some((c) => c.expect.tools === 'none')).toBe(true)
    // The loader's own order rule: by file name, whatever the ids inside are.
    const idsByFileName = readdirSync(FIXTURES)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => (JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as EvalCase).id)
    expect(cases.map((c) => c.id)).toEqual(idsByFileName)
  })

  it('returns cases in file-name order, which is not the order of their ids', () => {
    const second = { ...MINIMAL, id: 'life-balance-02' }
    const first = { ...MINIMAL, id: 'life-balance' }
    // Written in the other order: the order on disk is not what decides either.
    const dir = dirWith({
      'life-balance.json': JSON.stringify(first),
      'life-balance-02.json': JSON.stringify(second),
    })

    // `-` sorts before `.`, so `life-balance-02.json` is the first file name.
    expect(loadCases(dir).map((c) => c.id)).toEqual(['life-balance-02', 'life-balance'])
  })

  it('names the file when a case is malformed', () => {
    const dir = dirWith({ 'good.json': JSON.stringify(MINIMAL), 'bad.json': '{"id":"x"}' })
    expect(() => loadCases(dir)).toThrow(/bad\.json/)
  })

  it('names the file when it is not JSON, ignoring other file types', () => {
    const dir = dirWith({ 'broken.json': '{nope', 'README.md': 'not a case' })
    expect(() => loadCases(dir)).toThrow(/broken\.json/)
  })

  it('rejects a duplicated id and an empty directory', () => {
    const dir = dirWith({ 'a.json': JSON.stringify(MINIMAL), 'b.json': JSON.stringify(MINIMAL) })
    expect(() => loadCases(dir)).toThrow(/b\.json.*minimal/)
    expect(() => loadCases(dirWith({}))).toThrow(/no case files/i)
  })
})

const CACHED = { anthropic: { cacheControl: { type: 'ephemeral' } } }

describe('buildEvalRequest', () => {
  // A test-only copy: a change to the shipped fixture moves nothing pinned here.
  const [first] = loadCases(path.resolve(__dirname, 'cases')).filter(
    (c) => c.id === 'update-after-confirm',
  )
  const evalCase = first as EvalCase

  it('builds the route’s request: the cached stable prefix, then the context opening the newest turn', async () => {
    const request = await buildEvalRequest(evalCase, 'model-a', 1000)
    expect(request.model).toBe('model-a')
    expect(request.maxOutputTokens).toBe(1000)
    expect(request.instructions).toEqual(buildChatInstructions(buildSystemPrompt()))
    expect(request.messages).toEqual([
      { role: 'user', content: 'Move my pottery class to Friday at the same time.' },
      { role: 'assistant', content: evalCase.history[1]!.content, providerOptions: CACHED },
      {
        role: 'user',
        content: [
          { type: 'text', text: renderCaseContext(evalCase.context) },
          { type: 'text', text: '[CONFIRM] Move Pottery class to Friday 18:00' },
        ],
      },
    ])
  })

  it('sends exactly the advisor tools, none of them executable', async () => {
    const request = await buildEvalRequest(evalCase, 'model-a', 1000)
    expect(Object.keys(request.tools)).toEqual([...ADVISOR_TOOL_NAMES])
    for (const tool of Object.values(request.tools)) {
      expect('execute' in tool && tool.execute !== undefined).toBe(false)
    }
  })

  it.each([
    ['ASCII', 'Move my run to 7am tomorrow, please.'],
    ['CJK', '明日の朝七時にランニングを移動してください'],
    ['emoji', '🏃‍♀️ then 🧘🏽 at 🌅'],
  ])('reserves one input token per UTF-8 byte of %s text', async (name, text) => {
    const bytes = Buffer.byteLength(text, 'utf8')
    // A token covers at least one byte, so the byte count bounds the token count.
    expect(estimateTokens(bytes)).toBeGreaterThanOrEqual(bytes)
    if (name !== 'ASCII') expect(bytes).toBeGreaterThan(text.length)

    const one = await buildEvalRequest(evalCaseSchema.parse(MINIMAL), 'model-a', 1000)
    const longer = await buildEvalRequest(
      evalCaseSchema.parse({ ...MINIMAL, userTurn: `${MINIMAL.userTurn}${text}` }),
      'model-a',
      1000,
    )
    // Every byte added to the turn adds one token to the reservation: bytes, not characters.
    expect(longer.estimatedInputTokens - one.estimatedInputTokens).toBe(bytes)
  })

  it('reserves more tokens than the bytes of everything the request carries', async () => {
    const request = await buildEvalRequest(evalCase, 'model-a', 1000)
    let toolBytes = 0
    for (const [name, definition] of Object.entries(request.tools)) {
      const schema = JSON.stringify(await asSchema(definition.inputSchema).jsonSchema)
      toolBytes += Buffer.byteLength(`${name}${definition.description}${schema}`, 'utf8')
    }
    const textBytes = Buffer.byteLength(
      [
        ...request.instructions.map((part) => part.content),
        ...request.messages.flatMap(({ content }) =>
          typeof content === 'string'
            ? [content]
            : content.map((part) => ('text' in part ? part.text : '')),
        ),
      ].join(''),
      'utf8',
    )

    expect(request.estimatedInputTokens).toBeGreaterThan(textBytes + toolBytes)
  })

  it('renders the context block in the route’s format, this week only, in time order', () => {
    const block = renderCaseContext({
      ...evalCase.context,
      events: [
        ...evalCase.context.events,
        {
          id: 'later',
          title: 'Next month',
          startAt: '2031-04-20T09:00:00.000Z',
          allDay: true,
          completed: false,
          fixed: false,
          details: [],
        },
      ],
    })
    expect(block).toContain('Date: 2031-03-12\nWeek: 2031-03-09 – 2031-03-15\nTimezone: UTC')
    expect(block).toContain('Credits remaining: 500')
    expect(block).not.toContain('Next month')
    expect(block.indexOf('Morning swim · 2031-03-11 07:00 — done')).toBeLessThan(
      block.indexOf('Pottery class · 2031-03-13 18:00 — pending'),
    )
    expect(block).toContain(
      'Quarterly review · 2031-03-14 10:00 — pending [fixed]\n    · note: bring the printed agenda',
    )
    expect(block).toContain('Morning swim — Tue, Thu 07:00 · target 2/wk · this week 1/2')
    expect(block).toContain('Team stand-up — Weekdays 09:30')
  })

  // cybond-specs#52: as in the route, each line is named by the turn's short
  // ref (events in line order; habits, then series), never by the case's ids.
  it('names each line by the short ref the route would give it, never by its id', () => {
    const { context } = evalCase
    const block = renderCaseContext(context)
    expect(block).toContain('  [e1] Morning swim · 2031-03-11 07:00')
    expect(block).toContain('  [e2] Pottery class · 2031-03-13 18:00')
    expect(block).toContain('  [e3] Quarterly review · 2031-03-14 10:00')
    expect(block).toContain('  [s1] Morning swim — Tue, Thu 07:00')
    expect(block).toContain('  [s2] Team stand-up — Weekdays 09:30')
    for (const { id } of [...context.events, ...context.habits, ...context.series]) {
      expect(block).not.toContain(id)
    }

    const refs = caseTurnRefs(context)
    expect(refs.events.idFor('e2')).toBe(
      context.events.find((e) => e.title === 'Pottery class')!.id,
    )
    expect(refs.events.idFor('e3')).toBe(
      context.events.find((e) => e.title === 'Quarterly review')!.id,
    )
    expect(refs.series.idFor('s2')).toBe(context.series[0]!.id)
    // Only what the block shows has a ref.
    expect(refs.events.idFor('e4')).toBeUndefined()
  })
})

describe('a context that left items out', () => {
  const context = { now: '2031-03-12T15:30:00.000Z', timeZone: 'UTC', credits: 10 }
  const rendered = (importedLeftOut?: boolean): string =>
    renderCaseContext(
      evalCaseSchema.parse({ ...MINIMAL, context: { ...context, importedLeftOut } }).context,
    )

  it('says so in its block, as the route does, and only when the case asks', () => {
    expect(rendered(true)).toMatch(/are not listed in this context/)
    expect(rendered()).not.toMatch(/are not listed in this context/)
  })
})

describe('the request prefix fingerprint', () => {
  const TOOLS = { a: { description: 'first', inputSchema: z.object({ x: z.string() }) } }
  const SHA256_HEX = /^[0-9a-f]{64}$/

  it('is a stable sha-256 of the prefix, whatever the case', async () => {
    const first = await fingerprintPrefix('prompt', buildRecordOnlyTools())
    expect(first).toMatch(SHA256_HEX)
    expect(await fingerprintPrefix('prompt', buildRecordOnlyTools())).toBe(first)
    expect(await requestPrefixFingerprint()).toBe(
      await fingerprintPrefix(buildSystemPrompt(), buildRecordOnlyTools()),
    )
  })

  // cybond-specs#52: where the context and the cache marks sit is part of the
  // request too, so a measurement taken on the older layout is refused.
  it('covers the request layout: placeholder text laid out by the route’s own builders', async () => {
    expect(requestLayout()).toEqual({
      instructions: [{ role: 'system', content: '<system>', providerOptions: CACHED }],
      messages: [
        { role: 'user', content: '<earlier turn>' },
        { role: 'assistant', content: '<reply>', providerOptions: CACHED },
        {
          role: 'user',
          content: [
            { type: 'text', text: '<context>' },
            { type: 'text', text: '<turn>' },
          ],
        },
      ],
    })
    const moved = { ...requestLayout(), instructions: [] }
    expect(await fingerprintPrefix('prompt', TOOLS as never, moved)).not.toBe(
      await fingerprintPrefix('prompt', TOOLS as never),
    )
    expect(await fingerprintPrefix('prompt', TOOLS as never, requestLayout())).toBe(
      await fingerprintPrefix('prompt', TOOLS as never),
    )
  })

  it('moves with the system prompt, a tool name, a description or an input schema', async () => {
    const base = await fingerprintPrefix('prompt', TOOLS as never)
    const variants = [
      await fingerprintPrefix('prompt changed', TOOLS as never),
      await fingerprintPrefix('prompt', { b: TOOLS.a } as never),
      await fingerprintPrefix('prompt', { a: { ...TOOLS.a, description: 'other' } } as never),
      await fingerprintPrefix('prompt', {
        a: { ...TOOLS.a, inputSchema: z.object({ x: z.number() }) },
      } as never),
      await fingerprintPrefix('prompt', { ...TOOLS, c: TOOLS.a } as never),
    ]
    for (const variant of variants) expect(variant).not.toBe(base)
    expect(new Set(variants).size).toBe(variants.length)
  })
})
