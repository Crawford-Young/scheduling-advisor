// @vitest-environment node
import './no-fsync'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { APICallError, NoObjectGeneratedError, tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import { loadCases } from '../../../../evals/cy/case-schema'
import { createAnthropicEvalClient, createEvalClient } from '../../../../evals/cy/client'
import { EVAL_CONFIG, type ModelPrice } from '../../../../evals/cy/config'
import { openLedger } from '../../../../evals/cy/ledger'
import { buildGraderRequest, parseGrade } from '../../../../evals/cy/grading'
import {
  buildEvalRequest,
  renderCaseContext,
  type ModelRequest,
} from '../../../../evals/cy/request'
import { EvalRequestError, runTasks, type ModelResponse } from '../../../../evals/cy/runner'

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>
type Content = GenerateResult['content']

/** Test-only copies of cases: a change to the shipped fixtures moves nothing pinned here. */
const CASES = loadCases(path.resolve(__dirname, 'cases'))
const CASE = CASES.find((c) => c.id === 'propose-event-weekly')!
const MODEL = 'model-under-test'
const MAX_OUTPUT = 321
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1,
  outputPerMTok: 1,
  cacheWritePerMTok: 2,
  cacheReadPerMTok: 0.1,
}

/** The grade schema as JSON schema: what the SDK is handed for the grader's reply. */
const GRADE_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    grounded: { type: 'integer', minimum: 1, maximum: 5 },
    responsive: { type: 'integer', minimum: 1, maximum: 5 },
    concise: { type: 'integer', minimum: 1, maximum: 5 },
    protocol: { type: 'integer', minimum: 1, maximum: 5 },
    rationale: { type: 'string' },
  },
  required: ['grounded', 'responsive', 'concise', 'protocol', 'rationale'],
  additionalProperties: false,
}

/** Provider usage in the SDK's own shape: `total` is every input class added up. */
function providerUsage(
  noCache: number | undefined,
  cacheRead: number | undefined,
  cacheWrite: number | undefined,
  output: number | undefined,
): GenerateResult['usage'] {
  const total = noCache === undefined ? undefined : noCache + (cacheRead ?? 0) + (cacheWrite ?? 0)
  return {
    inputTokens: { total, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text: output, reasoning: undefined },
  }
}

function generated(
  content: Content,
  finishReason: GenerateResult['finishReason'] = { unified: 'stop', raw: 'end_turn' },
  usage = providerUsage(100, 600, 300, 50),
): GenerateResult {
  return { content, finishReason, usage, warnings: [] }
}

function mockModel(doGenerate: GenerateResult | (() => Promise<GenerateResult>)) {
  return new MockLanguageModelV4({ modelId: MODEL, doGenerate })
}

async function caseRequest() {
  return buildEvalRequest(CASE, MODEL, MAX_OUTPUT)
}

describe('createEvalClient: the request the provider receives', () => {
  it('carries the system prompt, the cache breakpoint, the context, the tools and the output ceiling', async () => {
    const model = mockModel(generated([{ type: 'text', text: 'Sure.' }]))
    const resolved: string[] = []
    const client = createEvalClient((id) => {
      resolved.push(id)
      return model
    })

    await client.send(await caseRequest())

    expect(resolved).toEqual([MODEL])
    expect(model.doGenerateCalls).toHaveLength(1)
    const call = model.doGenerateCalls[0]!
    expect(call.prompt.slice(0, 1)).toEqual([
      {
        role: 'system',
        content: buildSystemPrompt(),
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      },
    ])
    // cybond-specs#52: as in the route, the context opens the newest user turn.
    expect(call.prompt.slice(1)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: renderCaseContext(CASE.context) },
          { type: 'text', text: CASE.userTurn },
        ],
      },
    ])
    expect(call.maxOutputTokens).toBe(MAX_OUTPUT)
    expect(call.tools?.map((t) => t.name)).toEqual([...ADVISOR_TOOL_NAMES])
    for (const sent of call.tools ?? []) {
      expect(sent).toMatchObject({
        type: 'function',
        description:
          CHAT_TOOL_DEFINITIONS[sent.name as keyof typeof CHAT_TOOL_DEFINITIONS].description,
      })
    }
    // As in the chat route: the model is free to call a tool or not.
    expect(call.toolChoice).toEqual({ type: 'auto' })
  })

  // The provider client rewrites a forced tool choice and a thinking parameter for
  // some model ids before they reach the wire, so the wire pins below cannot see
  // them on every model. This pins what the eval itself hands the SDK.
  it('hands the SDK no thinking parameter, no forced tool choice and no other provider option', async () => {
    const model = mockModel(generated([{ type: 'text', text: 'Sure.' }]))

    // Only the call is under test; what the client makes of the canned reply is not.
    await createEvalClient(() => model)
      .send(await caseRequest())
      .catch(() => undefined)

    const call = model.doGenerateCalls[0]!
    expect(call.providerOptions ?? {}).toEqual({})
    expect(call.toolChoice).toEqual({ type: 'auto' })
    expect(JSON.stringify(call)).not.toMatch(/fallback|thinking/i)
    // A turn asks for plain text: structured output is the grader's alone.
    expect(call.responseFormat).toBeUndefined()
  })

  it('asks the SDK for the grader reply as native structured output against the grade schema', async () => {
    const model = mockModel(generated([{ type: 'text', text: '{}' }]))
    const turn = { text: 'Sure.', toolCalls: [], finishReason: 'stop', rawFinishReason: undefined }
    const request = buildGraderRequest(
      CASE,
      { ...turn, usage: undefined },
      'Rubric.',
      MODEL,
      9,
      'high',
    )

    await createEvalClient(() => model).send(request)

    const call = model.doGenerateCalls[0]!
    expect(call.responseFormat).toEqual({ type: 'json', schema: GRADE_JSON_SCHEMA })
    expect(call.providerOptions).toEqual({
      anthropic: {
        thinking: { type: 'disabled' },
        effort: 'high',
        // Never the forced-tool fallback: the format rides on `output_config`.
        structuredOutputMode: 'outputFormat',
      },
    })
    expect(call.tools ?? []).toEqual([])
  })
})

describe('createEvalClient: the response', () => {
  it('reads uncached input, cache read, cache write and output from the reported usage', async () => {
    const client = createEvalClient(() => mockModel(generated([{ type: 'text', text: 'Sure.' }])))

    const response = await client.send(await caseRequest())

    // Input is net of the cache classes: 100, not the provider's total of 1000.
    expect(response).toEqual({
      text: 'Sure.',
      toolCalls: [],
      finishReason: 'stop',
      rawFinishReason: 'end_turn',
      usage: { inputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300, outputTokens: 50 },
    })
  })

  it('records a tool call as data in one request and never runs a tool', async () => {
    const args = { title: 'Yoga', date: '2031-03-17', start: '07:00', end: '08:00' }
    const model = mockModel(
      generated(
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'proposeEvent',
            input: JSON.stringify(args),
          },
        ],
        { unified: 'tool-calls', raw: 'tool_use' },
      ),
    )
    const execute = vi.fn(async () => 'ran')
    const request = await caseRequest()
    // Even a request that arrives carrying an executor must not run it.
    const armed = {
      ...request,
      tools: {
        ...request.tools,
        proposeEvent: tool({ ...CHAT_TOOL_DEFINITIONS.proposeEvent, execute }),
      },
    }

    const response = await createEvalClient(() => model).send(armed)

    expect(execute).not.toHaveBeenCalled()
    expect(model.doGenerateCalls).toHaveLength(1)
    expect(response.toolCalls).toEqual([{ name: 'proposeEvent', args }])
    expect(response.finishReason).toBe('tool-calls')
    expect(response.text).toBe('')
  })

  it('records a call to a tool that was never sent instead of failing the turn', async () => {
    const model = mockModel(
      generated(
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'createEvent',
            input: JSON.stringify({ title: 'Yoga' }),
          },
        ],
        { unified: 'tool-calls', raw: 'tool_use' },
      ),
    )

    const response = await createEvalClient(() => model).send(await caseRequest())

    expect(response.toolCalls).toEqual([{ name: 'createEvent', args: { title: 'Yoga' } }])
  })

  it('passes a refusal through as the finish reason', async () => {
    const model = mockModel(generated([], { unified: 'content-filter', raw: 'refusal' }))

    const response = await createEvalClient(() => model).send(await caseRequest())

    expect(response.finishReason).toBe('content-filter')
    expect(response.rawFinishReason).toBe('refusal')
    expect(response.text).toBe('')
  })
})

describe('createEvalClient: usage reaches the ledger', () => {
  const MICRO = 1_000_000
  function ledger() {
    const filePath = path.join(mkdtempSync(path.join(tmpdir(), 'cy-client-')), 'ledger.json')
    return openLedger({ capUsd: 100, prices: { [MODEL]: PRICE }, filePath })
  }

  async function runOne(client: ReturnType<typeof createEvalClient>) {
    const spend = ledger()
    const request = await caseRequest()
    const outcome = await runTasks({
      tasks: [{ key: 'k', meta: {}, request }],
      client,
      ledger: spend,
      concurrency: 1,
      maxRetries: 0,
    })
    const worst = spend.worstCaseUsd(MODEL, request.estimatedInputTokens, MAX_OUTPUT)
    return { spend, outcome, worst }
  }

  it('settles a response with no usage as missing: the full reservation', async () => {
    const model = mockModel(
      generated(
        [{ type: 'text', text: 'Sure.' }],
        undefined,
        providerUsage(undefined, undefined, undefined, undefined),
      ),
    )

    const { spend, worst } = await runOne(createEvalClient(() => model))

    expect(spend.entries).toHaveLength(1)
    expect(spend.entries[0]).toMatchObject({
      basis: 'worst-case',
      costMicroUsd: Math.round(worst * MICRO),
    })
    expect(spend.spentUsd).toBe(worst)
  })

  it.each([
    ['NaN', Number.NaN],
    ['negative', -5],
    ['fractional', 1.5],
  ])(
    'drops a %s token count on the success path, so the request settles at its full reservation',
    async (_name, bad) => {
      const model = mockModel(
        generated([{ type: 'text', text: 'Sure.' }], undefined, providerUsage(bad, 0, 0, 50)),
      )

      const { spend, outcome, worst } = await runOne(createEvalClient(() => model))

      expect(outcome.records[0]!.response).toMatchObject({ text: 'Sure.', usage: undefined })
      expect(spend.entries[0]).toMatchObject({ basis: 'worst-case', reason: 'no usage reported' })
      expect(spend.spentUsd).toBe(worst)
    },
  )

  it('settles a response with usage to what was reported', async () => {
    const model = mockModel(generated([{ type: 'text', text: 'Sure.' }]))

    const { spend } = await runOne(createEvalClient(() => model))

    // 100 input + 50 output at 1, 300 written at 2, 600 read at 0.1, per million.
    expect(spend.entries[0]).toMatchObject({ basis: 'usage' })
    expect(spend.spentUsd).toBeCloseTo((100 + 50 + 600 + 60) / 1_000_000)
  })

  it('does not retry inside the SDK: one provider call per send, even for a retryable error', async () => {
    const model = mockModel(async () => {
      throw new APICallError({
        message: 'Overloaded',
        url: 'https://provider.invalid/v1/messages',
        requestBodyValues: {},
        statusCode: 529,
        isRetryable: true,
      })
    })

    const { spend, outcome, worst } = await runOne(createEvalClient(() => model))

    expect(model.doGenerateCalls).toHaveLength(1)
    expect(outcome.records[0]).toMatchObject({ attempts: 1, error: 'Overloaded' })
    // No usage on the error: the provider may have billed it, so the reservation stands.
    expect(spend.entries[0]).toMatchObject({
      basis: 'worst-case',
      costMicroUsd: Math.round(worst * MICRO),
    })
  })

  it('surfaces the usage a provider error carries so the ledger settles to it', async () => {
    const model = mockModel(async () => {
      throw new NoObjectGeneratedError({
        message: 'No usable output',
        response: { id: 'r1', timestamp: new Date(0), modelId: MODEL },
        usage: {
          inputTokens: 1000,
          inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300 },
          outputTokens: 50,
          outputTokenDetails: { textTokens: 50, reasoningTokens: undefined },
          totalTokens: 1050,
        },
        finishReason: 'error',
      })
    })
    const client = createEvalClient(() => model)

    const thrown = await client.send(await caseRequest()).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(EvalRequestError)
    expect(thrown).toMatchObject({
      message: 'No usable output',
      usage: { inputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300, outputTokens: 50 },
    })

    const { spend } = await runOne(client)
    expect(spend.entries[0]).toMatchObject({ basis: 'usage' })
    expect(spend.spentUsd).toBeCloseTo((100 + 50 + 600 + 60) / 1_000_000)
  })

  it('wraps a thrown non-error value without inventing usage', async () => {
    const model = mockModel(async () => {
      throw 'socket closed'
    })

    const thrown = await createEvalClient(() => model)
      .send(await caseRequest())
      .catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(EvalRequestError)
    expect(thrown).toMatchObject({ message: 'socket closed', usage: undefined })
  })
})

describe('createAnthropicEvalClient: the wire request, against a fake fetch', () => {
  const KEY = 'test-key-not-real'
  const wireBody = z.object({
    model: z.string(),
    max_tokens: z.number(),
    system: z.array(
      z.object({ type: z.string(), text: z.string(), cache_control: z.unknown().optional() }),
    ),
    tools: z.array(z.object({ name: z.string() })),
    tool_choice: z.unknown().optional(),
    messages: z.array(z.unknown()),
  })

  it('sends one request with the key in a header and the breakpoint on the stable prefix', async () => {
    const seen: { url: string; headers: Headers; body: unknown }[] = []
    const fakeFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      })
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: MODEL,
          content: [{ type: 'text', text: 'Sure.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 600,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const response = await createAnthropicEvalClient(KEY, fakeFetch).send(await caseRequest())

    expect(seen).toHaveLength(1)
    const { url, headers, body } = seen[0]!
    expect(headers.get('x-api-key')).toBe(KEY)
    // The key travels in a header only: never in the URL or the body.
    expect(url).not.toContain(KEY)
    expect(JSON.stringify(body)).not.toContain(KEY)
    const wire = wireBody.parse(body)
    expect(wire.model).toBe(MODEL)
    expect(wire.max_tokens).toBe(MAX_OUTPUT)
    expect(wire.system).toEqual([
      { type: 'text', text: buildSystemPrompt(), cache_control: { type: 'ephemeral' } },
    ])
    expect(wire.tools.map((t) => t.name)).toEqual([...ADVISOR_TOOL_NAMES])
    expect(wire.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: renderCaseContext(CASE.context) },
          { type: 'text', text: CASE.userTurn },
        ],
      },
    ])
    expect(response).toMatchObject({
      text: 'Sure.',
      finishReason: 'stop',
      usage: { inputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 300, outputTokens: 50 },
    })
  })

  /** Sends `request` through the real provider client and returns the JSON body and headers it put on the wire. */
  async function wireOf(
    request: ModelRequest,
  ): Promise<{ body: Record<string, unknown>; headers: Headers }> {
    const seen: { body: Record<string, unknown>; headers: Headers }[] = []
    const fakeFetch: typeof fetch = async (_input, init) => {
      seen.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        headers: new Headers(init?.headers),
      })
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: request.model,
          content: [{ type: 'text', text: 'Sure.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    // Only the wire request is under test; what the client makes of the canned reply is not.
    await createAnthropicEvalClient(KEY, fakeFetch)
      .send(request)
      .catch(() => undefined)
    expect(seen).toHaveLength(1)
    return seen[0]!
  }

  function graderRequest(model: string): ModelRequest {
    const reply = {
      text: 'Pottery class is at 18:00.',
      toolCalls: [],
      finishReason: 'stop',
      rawFinishReason: undefined,
      usage: undefined,
    }
    return buildGraderRequest(CASE, reply, 'Score the reply.', model, MAX_OUTPUT, 'high')
  }

  // The 5.5 and 5.6 models reject a disabled-thinking parameter and a forced tool choice,
  // and a refusal or an error must stay with the model that produced it.
  // The 5.6 models (adaptive thinking always on) also return 400 for `disabled`,
  // `between_tools` and `budget_tokens` thinking and for a forced `any`/`tool` choice.
  // The eval sets no thinking for any of them; for the 5.6 ids alone the provider
  // client adds adaptive thinking with a block binding, as it does for the chat route.
  const PROVIDER_THINKING = {
    type: 'adaptive',
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  }
  it.each([
    ['claude-sonnet-4-6', undefined],
    ['claude-opus-4-8', undefined],
    ['claude-sonnet-5-5', undefined],
    ['claude-opus-5-5', undefined],
    ['claude-sonnet-5-6', PROVIDER_THINKING],
    ['claude-opus-5-6', PROVIDER_THINKING],
  ])(
    'sends %s a turn with no fallback model, no thinking of its own and no forced tool choice',
    async (model, providerThinking) => {
      const { body, headers } = await wireOf(await buildEvalRequest(CASE, model, MAX_OUTPUT))

      expect(body.model).toBe(model)
      // The whole top-level body: anything else the client starts sending fails here.
      expect(Object.keys(body).sort()).toEqual([
        'max_tokens',
        'messages',
        'model',
        'system',
        ...(providerThinking ? ['thinking'] : []),
        'tool_choice',
        'tools',
      ])
      expect(body.thinking).toEqual(providerThinking)
      expect(body).not.toHaveProperty('fallback')
      expect(body).not.toHaveProperty('fallbacks')
      // The model chooses: never `any`, never a named tool, never `none`.
      expect(body.tool_choice).toEqual({ type: 'auto' })
      expect(JSON.stringify({ ...body, thinking: undefined })).not.toMatch(/fallback|thinking/i)
      expect([...headers.keys()].join(',')).not.toMatch(/fallback/i)
    },
  )

  it('sends the grader request with thinking off at an explicit effort, and no tools or fallback', async () => {
    const { body } = await wireOf(graderRequest(EVAL_CONFIG.graderModel))

    expect(Object.keys(body).sort()).toEqual([
      'max_tokens',
      'messages',
      'model',
      'output_config',
      'system',
      'thinking',
    ])
    expect(body.model).toBe('claude-opus-5')
    expect(body.thinking).toEqual({ type: 'disabled' })
    // Native structured output: the schema rides on `output_config.format`, beside the
    // effort, and no `json` tool is forced (the key list above has no tools or tool_choice).
    // The provider moves the bounds the decoder does not take into the description.
    const bounded = { type: 'integer', description: 'minimum: 1; maximum: 5.' }
    expect(body.output_config).toEqual({
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: {
            grounded: bounded,
            responsive: bounded,
            concise: bounded,
            protocol: bounded,
            rationale: { type: 'string' },
          },
          required: ['grounded', 'responsive', 'concise', 'protocol', 'rationale'],
          additionalProperties: false,
        },
      },
    })
    expect(body.max_tokens).toBe(MAX_OUTPUT)
  })

  /** The grader's reply as the provider sends it: `text` under `stop_reason`. */
  async function graderAnswer(text: string, stopReason: string): Promise<ModelResponse> {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: EVAL_CONFIG.graderModel,
          content: [{ type: 'text', text }],
          stop_reason: stopReason,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    return createAnthropicEvalClient(KEY, fakeFetch).send(graderRequest(EVAL_CONFIG.graderModel))
  }

  it('reads a structured grade whose rationale holds double quotes', async () => {
    const grade = {
      grounded: 5,
      responsive: 4,
      concise: 4,
      protocol: 5,
      rationale: 'It says "18:00" and calls the class "Pottery".',
    }

    const response = await graderAnswer(JSON.stringify(grade), 'end_turn')

    expect(response).toMatchObject({ finishReason: 'stop', rawFinishReason: 'end_turn' })
    expect(parseGrade(response)).toEqual({ status: 'graded', grade })
  })

  // Neither is thrown as a failed request: each comes back with its stop reason, to be
  // recorded as an unparseable grade and never sent again.
  it.each([
    [
      'max_tokens',
      'length',
      '{"grounded":5,"responsive":4,"concise":4,"protocol":5,"rationale":"It',
    ],
    ['refusal', 'content-filter', ''],
    ['refusal', 'content-filter', 'I will not grade this.'],
  ])('returns a grade that stopped at %s as %s, unparseable', async (raw, finish, text) => {
    const response = await graderAnswer(text, raw)

    expect(response).toMatchObject({ text, finishReason: finish, rawFinishReason: raw })
    expect(parseGrade(response)).toEqual({ status: 'unparseable', raw: text })
  })

  /** Sends `request` through the real client with a fake fetch that answers as `served`. */
  async function servedAs(request: ModelRequest, served: unknown): Promise<ModelResponse> {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          ...(served === undefined ? {} : { model: served }),
          content: [{ type: 'text', text: 'Sure.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    return createAnthropicEvalClient(KEY, fakeFetch).send(request)
  }

  it('records the model the provider says served a turn and a grade', async () => {
    const turn = await servedAs(await buildEvalRequest(CASE, MODEL, MAX_OUTPUT), MODEL)
    expect(turn.servedModel).toBe(MODEL)
    const grade = await servedAs(graderRequest(EVAL_CONFIG.graderModel), 'claude-opus-4-8')
    expect(grade.servedModel).toBe('claude-opus-4-8')
  })

  it('records no served model when the response names none, rather than the one asked for', async () => {
    const turn = await servedAs(await buildEvalRequest(CASE, MODEL, MAX_OUTPUT), undefined)
    expect(turn.servedModel).toBeUndefined()
  })

  describe('with the ambient key and token variables set', () => {
    const AMBIENT_KEY = 'ambient-test-key'
    const AMBIENT_TOKEN = 'ambient-test-token'

    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY', AMBIENT_KEY)
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', AMBIENT_TOKEN)
    })
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('authenticates with the key handed in and sends neither ambient value', async () => {
      const { headers, body } = await wireOf(await caseRequest())

      expect(headers.get('x-api-key')).toBe(KEY)
      expect(headers.has('authorization')).toBe(false)
      const sent = `${JSON.stringify([...headers.entries()])}${JSON.stringify(body)}`
      expect(sent).not.toContain(AMBIENT_KEY)
      expect(sent).not.toContain(AMBIENT_TOKEN)
    })

    // Given no key the provider factory would read the ambient variable itself.
    it.each([undefined, '', ' \t\n'])(
      'builds no client for the key %j, so the provider never falls back to the ambient one',
      async (missing) => {
        const fakeFetch = vi.fn<typeof fetch>()

        expect(() => createAnthropicEvalClient(missing, fakeFetch)).toThrow(
          'CY_EVAL_ANTHROPIC_KEY is not set or is blank',
        )
        expect(fakeFetch).not.toHaveBeenCalled()
      },
    )
  })

  it.each([
    [
      'a transport error',
      async (): Promise<Response> => {
        throw new Error(`connect failed, headers were x-api-key: ${KEY}`)
      },
    ],
    [
      'a provider error body',
      async (): Promise<Response> =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ])('throws no text holding the key when %s repeats it', async (_label, respond) => {
    const thrown: unknown = await createAnthropicEvalClient(KEY, respond)
      .send(await caseRequest())
      .catch((error: unknown) => error)

    expect(thrown).toBeInstanceOf(EvalRequestError)
    const error = thrown as EvalRequestError
    expect(error.message).toContain('x-api-key')
    expect(error.message).toContain('[redacted]')
    // Everything a caller could print or record of the error.
    const surfaces = [error.message, String(error), error.stack, JSON.stringify(error)]
    for (const text of surfaces) expect(text).not.toContain(KEY)
    expect(error.cause).toBeUndefined()
  })

  it('uses the global fetch when none is handed in', async () => {
    const globalFetch = vi.fn<typeof fetch>(async () => {
      throw new Error('offline in tests')
    })
    vi.stubGlobal('fetch', globalFetch)
    try {
      const thrown = await createAnthropicEvalClient(KEY)
        .send(await caseRequest())
        .catch((error: unknown) => error)

      expect(globalFetch).toHaveBeenCalledTimes(1)
      expect(thrown).toBeInstanceOf(EvalRequestError)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
