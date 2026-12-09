// @vitest-environment node
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { EXIT_OK, EXIT_REFUSED, main, type ProcessHooks } from '../../../../evals/cy/cli'
import { createAnthropicEvalClient } from '../../../../evals/cy/client'
import { EVAL_CONFIG } from '../../../../evals/cy/config'
import {
  EXIT_PROBE_REFUSED,
  PROBE_CREDENTIAL,
  PROBE_MAX_OUTPUT_TOKENS,
  runProbe,
} from '../../../../evals/cy/probe'

/**
 * `probe`: one request with a credential that is not a key, through the client
 * a sweep uses, to learn whether the harness reaches the provider's API from
 * where it runs. No test here opens a connection: `fetch` is a fake.
 */

const API_ORIGIN = 'https://api.anthropic.com'
const HTTP_UNAUTHORIZED = 401
const SECRET_VALUE = 'value-that-must-never-be-printed'
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}

interface WireRequest {
  readonly url: string
  readonly headers: Headers
  readonly body: { readonly model?: unknown; readonly max_tokens?: unknown }
}

interface Probe {
  readonly code: number
  readonly lines: string[]
  readonly text: string
  readonly sent: WireRequest[]
  readonly clientsBuilt: string[]
  readonly evalDir: string
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const UNAUTHORIZED = (): Response =>
  answer(HTTP_UNAUTHORIZED, {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
  })

async function probe(
  respond: () => Response | Promise<Response> = UNAUTHORIZED,
  env: Record<string, string | undefined> = {},
  argv: string[] = ['probe'],
): Promise<Probe> {
  const lines: string[] = []
  const sent: WireRequest[] = []
  const clientsBuilt: string[] = []
  // An empty directory: the probe reads no case and no rubric, and must leave it empty.
  const evalDir = mkdtempSync(path.join(tmpdir(), 'cy-probe-'))
  const fakeFetch: typeof fetch = async (input, init) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    })
    return respond()
  }
  const code = await main({
    argv,
    env,
    out: (line) => lines.push(line),
    createClient: (apiKey) => {
      clientsBuilt.push(apiKey)
      return createAnthropicEvalClient(apiKey, fakeFetch)
    },
    evalDir,
    proc: NO_PROC,
  })
  return { code, lines, text: lines.join('\n'), sent, clientsBuilt, evalDir }
}

describe('cy-eval probe: refused while a credential or a base URL is in the environment', () => {
  it.each([
    ['CY_EVAL_ANTHROPIC_KEY'],
    ['ANTHROPIC_API_KEY'],
    ['ANTHROPIC_AUTH_TOKEN'],
    ['ANTHROPIC_BASE_URL'],
  ])(
    'refuses with %s set: exit 2, no client, no request, the name and never the value',
    async (name) => {
      const { code, text, sent, clientsBuilt } = await probe(UNAUTHORIZED, { [name]: SECRET_VALUE })

      expect(code).toBe(EXIT_PROBE_REFUSED)
      expect(EXIT_PROBE_REFUSED).toBe(2)
      expect(clientsBuilt).toEqual([])
      expect(sent).toEqual([])
      expect(text).toContain(`Refused: ${name} is set`)
      expect(text).toContain(`env -u ${name} just cy-eval probe`)
      expect(text).toContain('docs/agents/cy-eval.md')
      expect(text).not.toContain(SECRET_VALUE)
    },
  )

  it('names every variable that is set, in one refusal', async () => {
    const { code, text, sent } = await probe(UNAUTHORIZED, {
      ANTHROPIC_BASE_URL: SECRET_VALUE,
      CY_EVAL_ANTHROPIC_KEY: SECRET_VALUE,
      ANTHROPIC_AUTH_TOKEN: SECRET_VALUE,
      ANTHROPIC_API_KEY: SECRET_VALUE,
    })

    expect(code).toBe(EXIT_PROBE_REFUSED)
    expect(sent).toEqual([])
    expect(text).toContain(
      'Refused: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, CY_EVAL_ANTHROPIC_KEY are set',
    )
    expect(text).toContain(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL -u CY_EVAL_ANTHROPIC_KEY just cy-eval probe',
    )
    expect(text).not.toContain(SECRET_VALUE)
  })

  it('refuses a credential variable under a name it was never told: any ANTHROPIC key or token', async () => {
    const { code, text, sent } = await probe(UNAUTHORIZED, { ANTHROPIC_FOUNDRY_API_KEY: 'x' })

    expect(code).toBe(EXIT_PROBE_REFUSED)
    expect(sent).toEqual([])
    expect(text).toContain('Refused: ANTHROPIC_FOUNDRY_API_KEY is set')
  })

  it('runs with those variables blank or absent, and with unrelated variables set', async () => {
    const { code, sent } = await probe(UNAUTHORIZED, {
      CY_EVAL_ANTHROPIC_KEY: '  ',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: '',
      ANTHROPIC_MODEL: 'some-model',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      MONKEY: 'see',
    })

    expect(code).toBe(EXIT_OK)
    expect(sent).toHaveLength(1)
  })

  it('takes no flag and no other argument: --confirm-spend means nothing to it', async () => {
    const { code, text, sent, clientsBuilt } = await probe(UNAUTHORIZED, {}, [
      'probe',
      '--confirm-spend',
    ])

    expect(code).toBe(EXIT_REFUSED)
    expect(text).toContain('Refused: probe takes no flag and no other argument')
    expect(clientsBuilt).toEqual([])
    expect(sent).toEqual([])
  })
})

describe('cy-eval probe: one request that cannot spend', () => {
  it('passes on a 401: one request to the API host, with the fixed credential and one output token', async () => {
    const { code, lines, sent, clientsBuilt, evalDir } = await probe()

    expect(code).toBe(EXIT_OK)
    // What a 401 proves and no more: which route the request took is not something the probe sees.
    expect(lines.at(-1)).toBe(
      'Probe passed: the API host answered 401 from here to a credential that is not a key. Nothing was spent and nothing was written.',
    )
    expect(lines.join('\n')).not.toMatch(/proxy|egress/i)
    // The sweep's own client construction, handed the credential that is not a key.
    expect(clientsBuilt).toEqual([PROBE_CREDENTIAL])
    expect(sent).toHaveLength(1)
    const [request] = sent
    expect(request?.url).toBe(`${API_ORIGIN}/v1/messages`)
    expect(request?.headers.get('x-api-key')).toBe(PROBE_CREDENTIAL)
    expect(request?.headers.has('authorization')).toBe(false)
    expect(request?.body.max_tokens).toBe(PROBE_MAX_OUTPUT_TOKENS)
    expect(PROBE_MAX_OUTPUT_TOKENS).toBe(1)
    expect(request?.body.model).toBe(EVAL_CONFIG.measureModel)
    // No ledger, no lock, no record, no results directory.
    expect(readdirSync(evalDir)).toEqual([])
  })

  it('sends a credential no one could mistake for a key', () => {
    expect(PROBE_CREDENTIAL).toMatch(/not-a-key/)
    expect(PROBE_CREDENTIAL).not.toMatch(/^sk-/)
  })

  it.each([[403], [407], [429], [500], [529]])(
    'fails on HTTP %i and names the status and the docs',
    async (status) => {
      const { code, text, sent, evalDir } = await probe(() =>
        answer(status, { type: 'error', error: { type: 'some_error', message: 'no' } }),
      )

      expect(code).toBe(EXIT_REFUSED)
      expect(sent).toHaveLength(1)
      expect(text).toContain(`Probe FAILED: expected HTTP 401, got HTTP ${status}`)
      expect(text).toContain('docs/agents/cy-eval.md')
      expect(text).not.toContain('Probe passed')
      expect(readdirSync(evalDir)).toEqual([])
    },
  )

  it('fails when a reply comes back: something accepted a credential that is not a key', async () => {
    const { code, text, sent } = await probe(() =>
      answer(200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: EVAL_CONFIG.measureModel,
        content: [{ type: 'text', text: 'Hi' }],
        stop_reason: 'max_tokens',
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 1 },
      }),
    )

    expect(code).toBe(EXIT_REFUSED)
    expect(sent).toHaveLength(1)
    expect(text).toContain('Probe FAILED: expected HTTP 401, got a reply')
    expect(text).toContain('docs/agents/cy-eval.md')
    expect(text).not.toContain('Probe passed')
  })

  it('fails on a network error and names the error class and code, with no status', async () => {
    const { code, text, sent, evalDir } = await probe(() => {
      const cause = Object.assign(new Error('Connect Timeout Error'), {
        name: 'ConnectTimeoutError',
        code: 'UND_ERR_CONNECT_TIMEOUT',
      })
      throw new TypeError('fetch failed', { cause })
    })

    expect(code).toBe(EXIT_REFUSED)
    expect(sent).toHaveLength(1)
    expect(text).toContain('Probe FAILED: no HTTP answer')
    expect(text).toContain('ConnectTimeoutError')
    expect(text).toContain('UND_ERR_CONNECT_TIMEOUT')
    expect(text).toContain('Connect Timeout Error')
    expect(text).toContain('docs/agents/cy-eval.md')
    expect(text).not.toContain('Probe passed')
    expect(readdirSync(evalDir)).toEqual([])
  })

  it('fails on a thrown value that is no error, naming what it was', async () => {
    const { code, text } = await probe(() => {
      // A transport may throw anything; the probe still has to say what it got.
      throw 'socket gone'
    })

    expect(code).toBe(EXIT_REFUSED)
    expect(text).toContain('Probe FAILED: no HTTP answer')
    expect(text).toContain('socket gone')
  })
})

describe('cy-eval probe: a client that cannot be built', () => {
  it('fails, with what was thrown, when the client throws something of its own', async () => {
    const lines: string[] = []

    const code = await runProbe({
      env: {},
      out: (line) => lines.push(line),
      createClient: () => {
        throw new RangeError('no client here')
      },
      model: 'model-a',
    })

    expect(code).toBe(EXIT_REFUSED)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Probe FAILED: no HTTP answer (RangeError: no client here)')
  })
})

describe('cy-eval --help', () => {
  it('lists probe beside the four spending modes', async () => {
    const { code, text, sent } = await probe(UNAUTHORIZED, {}, ['--help'])

    expect(code).toBe(EXIT_OK)
    expect(sent).toEqual([])
    expect(text).toContain('<measure|smoke|sweep|grade|probe>')
    expect(text).toMatch(/\n {2}probe {2,}one request with a credential that is not a key/)
  })
})
