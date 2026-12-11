// @vitest-environment node
import './no-fsync'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { EXIT_OK, EXIT_REFUSED, main, type ProcessHooks } from '../../../../evals/cy/cli'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import { openLedger, readLedger, type TokenUsage } from '../../../../evals/cy/ledger'
import type { ModelRequest } from '../../../../evals/cy/request'
import type { EvalClient, ModelResponse } from '../../../../evals/cy/runner'

// One US dollar per token in every class but cache reads, so costs read as token counts.
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1_000_000,
  outputPerMTok: 1_000_000,
  cacheWritePerMTok: 2_000_000,
  cacheReadPerMTok: 100_000,
}
const MICRO = 1_000_000
const STORED_CAP = 10
const RAISED_CAP = 20
const USAGE: TokenUsage = {
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
}
/** What `USAGE` costs at `PRICE`, in dollars. */
const SPENT = 3
const HELD = 4
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

function ledgerPath(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'cy-raise-')), 'ledger.json')
}

function options(filePath: string, capUsd: number, raiseCap?: boolean) {
  return { capUsd, prices: { m: PRICE }, filePath, ...(raiseCap ? { raiseCap } : {}) }
}

/** A ledger with one settled entry and one grading hold, stored under `STORED_CAP`. */
function spentLedger(): string {
  const filePath = ledgerPath()
  const ledger = openLedger(options(filePath, STORED_CAP))
  ledger.settle(ledger.reserve('m', 'turn:m:c1', 1, 2)!, USAGE)
  expect(ledger.holdBlock('c1', 0, HELD * MICRO, 0)).toBe(true)
  expect(ledger.close()).toBe(true)
  return filePath
}

function withoutCap(text: string): string {
  const rest = JSON.parse(text) as Record<string, unknown>
  delete rest.capMicroUsd
  delete rest.capRaises
  return JSON.stringify(rest)
}

describe('raiseCap on the ledger', () => {
  it('raises the stored cap once and leaves spent, entries and holds byte-identical', () => {
    const filePath = spentLedger()
    const before = readFileSync(filePath, 'utf8')

    const ledger = openLedger(options(filePath, RAISED_CAP, true))
    expect(ledger.capUsd).toBe(RAISED_CAP)
    expect(ledger.raisedFromUsd).toBe(STORED_CAP)
    expect(ledger.spentUsd).toBe(SPENT)
    expect(ledger.heldUsd).toBe(HELD)
    expect(ledger.close()).toBe(true)

    const after = readFileSync(filePath, 'utf8')
    expect(withoutCap(after)).toBe(withoutCap(before))
    const stored = JSON.parse(after) as { capMicroUsd: number; capRaises: unknown[] }
    expect(stored.capMicroUsd).toBe(RAISED_CAP * MICRO)
    expect(stored.capRaises).toEqual([
      { fromMicroUsd: STORED_CAP * MICRO, toMicroUsd: RAISED_CAP * MICRO, at: expect.any(String) },
    ])
  })

  it('records when the raise happened', () => {
    const filePath = spentLedger()
    const start = Date.now()
    openLedger(options(filePath, RAISED_CAP, true)).close()
    const { capRaises } = JSON.parse(readFileSync(filePath, 'utf8')) as {
      capRaises: { at: string }[]
    }
    const at = capRaises[0]!.at
    expect(at).toMatch(ISO_TIME)
    expect(Date.parse(at)).toBeGreaterThanOrEqual(start)
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now())
  })

  it('refuses a raise to a cap at or below the stored one, a second raise included', () => {
    const filePath = spentLedger()
    expect(() => openLedger(options(filePath, STORED_CAP, true))).toThrow(/nothing to raise/)
    expect(() => openLedger(options(filePath, STORED_CAP - 1, true))).toThrow(/nothing to raise/)
    expect(() => readLedger(options(filePath, STORED_CAP, true))).toThrow(/nothing to raise/)

    openLedger(options(filePath, RAISED_CAP, true)).close()
    const raised = readFileSync(filePath, 'utf8')
    expect(() => openLedger(options(filePath, RAISED_CAP, true))).toThrow(/nothing to raise/)
    // Refused before anything is written, and the lock is let go.
    expect(readFileSync(filePath, 'utf8')).toBe(raised)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
    const { capRaises } = JSON.parse(raised) as { capRaises: unknown[] }
    expect(capRaises).toHaveLength(1)
  })

  it('refuses a raise where there is no ledger, and creates none', () => {
    const filePath = ledgerPath()
    expect(() => readLedger(options(filePath, RAISED_CAP, true))).toThrow(/no ledger/)
    expect(() => openLedger(options(filePath, RAISED_CAP, true))).toThrow(/no ledger/)
    expect(existsSync(filePath)).toBe(false)
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })

  it('shows the raise to a dry read without writing it', () => {
    const filePath = spentLedger()
    const before = readFileSync(filePath, 'utf8')
    const view = readLedger(options(filePath, RAISED_CAP, true))
    expect(view.capUsd).toBe(RAISED_CAP)
    expect(view.raisedFromUsd).toBe(STORED_CAP)
    expect(readFileSync(filePath, 'utf8')).toBe(before)
  })

  it('keeps the lower stored cap on an open without raiseCap', () => {
    const filePath = spentLedger()
    const ledger = openLedger(options(filePath, RAISED_CAP))
    expect(ledger.capUsd).toBe(STORED_CAP)
    expect(ledger.raisedFromUsd).toBeUndefined()
    ledger.close()
  })

  it('loads a ledger written before capRaises existed, and adds no capRaises to it', () => {
    const filePath = ledgerPath()
    const old = JSON.stringify(
      {
        version: 2,
        capMicroUsd: STORED_CAP * MICRO,
        spentMicroUsd: SPENT * MICRO,
        open: [],
        entries: [
          { id: 'r1', model: 'm', label: 'old', costMicroUsd: SPENT * MICRO, basis: 'usage' },
        ],
      },
      null,
      2,
    )
    writeFileSync(filePath, old)
    expect(readLedger(options(filePath, STORED_CAP)).spentUsd).toBe(SPENT)
    openLedger(options(filePath, STORED_CAP)).close()
    expect(readFileSync(filePath, 'utf8')).toBe(old)

    // And it can be raised, keeping what it held.
    const ledger = openLedger(options(filePath, RAISED_CAP, true))
    expect(ledger.spentUsd).toBe(SPENT)
    ledger.close()
  })

  it('does not raise a blocked ledger, and the block stays', () => {
    const filePath = ledgerPath()
    const blocked = { reason: 'billed above its reservation', entryId: 'r1' }
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 2,
        capMicroUsd: STORED_CAP * MICRO,
        spentMicroUsd: 0,
        open: [],
        entries: [],
        blocked,
      }),
    )
    const view = readLedger(options(filePath, RAISED_CAP, true))
    expect(view.blocked).toEqual(blocked)
    expect(view.capUsd).toBe(STORED_CAP)
    expect(view.raisedFromUsd).toBeUndefined()
  })
})

// --- The command line ---

const CLI_PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1000,
  outputPerMTok: 10_000,
  cacheWritePerMTok: 200,
  cacheReadPerMTok: 100,
}
const CONFIG_CAP = 100_000
const LOWERED_CAP = 50_000
const CONFIG: EvalConfig = {
  ...EVAL_CONFIG,
  capUsd: CONFIG_CAP,
  maxOutputTokens: 100,
  graderMaxOutputTokens: 100,
  concurrency: 2,
  maxRetries: 0,
  repeats: 1,
  measureModel: 'model-a',
  graderModel: 'grader',
  sweepModels: ['model-a'],
  prices: { 'model-a': CLI_PRICE, grader: CLI_PRICE },
}
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}
const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
const TEST_CASES = path.resolve(__dirname, 'cases')
const CLI_USAGE: TokenUsage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
}

function reply(request: ModelRequest): ModelResponse {
  return {
    text: 'Pottery class is at 18:00 on Thursday.',
    toolCalls: [],
    finishReason: 'stop',
    rawFinishReason: undefined,
    usage: CLI_USAGE,
    servedModel: request.model,
  }
}

function cli(): {
  run(args: string[]): Promise<number>
  output(): string
  sent: ModelRequest[]
  ledgerFile: string
} {
  const root = mkdtempSync(path.join(tmpdir(), 'cy-raise-cli-'))
  const cases = mkdtempSync(path.join(tmpdir(), 'cy-raise-cases-'))
  copyFileSync(
    path.join(TEST_CASES, 'plain-advice-no-tool.json'),
    path.join(cases, 'plain-advice-no-tool.json'),
  )
  const measurement = path.join(root, 'measurement.json')
  writeFileSync(
    measurement,
    JSON.stringify({
      version: 1,
      models: {},
      probe: { failures: [], verified: ['model-a', 'grader'] },
    }),
  )
  const results = path.join(root, 'out')
  const lines: string[] = []
  const sent: ModelRequest[] = []
  const client: EvalClient = {
    send: async (request) => {
      sent.push(request)
      return reply(request)
    },
  }
  return {
    sent,
    ledgerFile: path.join(results, 'ledger.json'),
    output: () => lines.join('\n'),
    run: (args) => {
      lines.length = 0
      return main({
        argv: [...args, '--measurement', measurement, '--cases', cases, '--results', results],
        env: { CY_EVAL_ANTHROPIC_KEY: 'test-key-not-real' },
        out: (line) => lines.push(line),
        createClient: () => client,
        evalDir: EVAL_DIR,
        proc: NO_PROC,
        config: CONFIG,
      })
    },
  }
}

function stored(file: string): { capMicroUsd: number; capRaises?: { at: string }[] } {
  return JSON.parse(readFileSync(file, 'utf8')) as {
    capMicroUsd: number
    capRaises?: { at: string }[]
  }
}

describe('--raise-cap', () => {
  it('is refused with --cap-usd', async () => {
    const h = cli()
    expect(await h.run(['sweep', '--confirm-spend', '--raise-cap', '--cap-usd', '40'])).toBe(
      EXIT_REFUSED,
    )
    expect(h.output()).toContain('Refused: --raise-cap cannot be given with --cap-usd')
    expect(await h.run(['sweep', '--raise-cap', '--cap-usd', '40'])).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])
    expect(existsSync(h.ledgerFile)).toBe(false)
  })

  it('is refused where there is no ledger yet, dry or confirmed', async () => {
    const h = cli()
    expect(await h.run(['sweep', '--raise-cap'])).toBe(EXIT_REFUSED)
    expect(h.output()).toMatch(/Refused: .*no ledger.*nothing to raise/)
    expect(await h.run(['sweep', '--confirm-spend', '--raise-cap'])).toBe(EXIT_REFUSED)
    expect(h.sent).toEqual([])
    expect(existsSync(h.ledgerFile)).toBe(false)
  })

  it('keeps a cap lowered by --cap-usd until --raise-cap, then raises it once', async () => {
    const h = cli()
    expect(await h.run(['sweep', '--confirm-spend', '--cap-usd', String(LOWERED_CAP)])).toBe(
      EXIT_OK,
    )
    expect(stored(h.ledgerFile).capMicroUsd).toBe(LOWERED_CAP * MICRO)

    // A later run without either flag stays under the lowered cap, config higher or not.
    expect(await h.run(['sweep', '--confirm-spend'])).toBe(EXIT_OK)
    expect(h.output()).toContain('Cap: $50000.0000')
    expect(stored(h.ledgerFile).capMicroUsd).toBe(LOWERED_CAP * MICRO)
    expect(stored(h.ledgerFile).capRaises).toBeUndefined()

    // A dry run says what it would do and writes nothing.
    const before = readFileSync(h.ledgerFile, 'utf8')
    expect(await h.run(['sweep', '--raise-cap'])).toBe(EXIT_OK)
    expect(h.output()).toContain('Would raise the cap: $50000.0000 → $100000.0000')
    expect(h.output()).toContain('Cap: $100000.0000')
    expect(readFileSync(h.ledgerFile, 'utf8')).toBe(before)

    const spentBefore = JSON.parse(before) as { spentMicroUsd: number; entries: unknown[] }
    const start = Date.now()
    expect(await h.run(['sweep', '--confirm-spend', '--raise-cap'])).toBe(EXIT_OK)
    expect(h.output()).toContain('Cap raised: $50000.0000 → $100000.0000')
    const after = JSON.parse(readFileSync(h.ledgerFile, 'utf8')) as {
      capMicroUsd: number
      spentMicroUsd: number
      entries: unknown[]
      capRaises: { fromMicroUsd: number; toMicroUsd: number; at: string }[]
    }
    expect(after.capMicroUsd).toBe(CONFIG_CAP * MICRO)
    expect(after.spentMicroUsd).toBe(spentBefore.spentMicroUsd)
    expect(after.entries).toEqual(spentBefore.entries)
    expect(after.capRaises).toEqual([
      { fromMicroUsd: LOWERED_CAP * MICRO, toMicroUsd: CONFIG_CAP * MICRO, at: expect.any(String) },
    ])
    expect(after.capRaises[0]!.at).toMatch(ISO_TIME)
    expect(Date.parse(after.capRaises[0]!.at)).toBeGreaterThanOrEqual(start)

    // No double raise: config now equals the stored cap.
    expect(await h.run(['sweep', '--confirm-spend', '--raise-cap'])).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('nothing to raise')
    expect(stored(h.ledgerFile).capRaises).toHaveLength(1)
  })

  it('does not lift a block: the blocked refusal comes first and the file is unchanged', async () => {
    const h = cli()
    expect(await h.run(['sweep', '--confirm-spend', '--cap-usd', String(LOWERED_CAP)])).toBe(
      EXIT_OK,
    )
    const body = JSON.parse(readFileSync(h.ledgerFile, 'utf8')) as Record<string, unknown>
    writeFileSync(
      h.ledgerFile,
      JSON.stringify({
        ...body,
        blocked: { reason: 'the ledger could not be written', entryId: 'x' },
      }),
    )
    const before = readFileSync(h.ledgerFile, 'utf8')
    const sent = h.sent.length
    expect(await h.run(['sweep', '--confirm-spend', '--raise-cap'])).toBe(EXIT_REFUSED)
    expect(h.output()).toContain('is blocked')
    expect(readFileSync(h.ledgerFile, 'utf8')).toBe(before)
    expect(h.sent).toHaveLength(sent)
  })
})
