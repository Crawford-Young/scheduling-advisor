// @vitest-environment node
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_REFUSED, main, type ProcessHooks } from '../../../../evals/cy/cli'
import { withVerifiedMeasurement } from './verified'
import { EVAL_CONFIG, type EvalConfig, type ModelPrice } from '../../../../evals/cy/config'
import { openLedger, readLedger, type SpendLedger } from '../../../../evals/cy/ledger'
import type { ModelRequest } from '../../../../evals/cy/request'
import {
  runTasks,
  type EvalClient,
  type EvalTask,
  type ModelResponse,
} from '../../../../evals/cy/runner'

/**
 * A throw outside a request (the ledger cannot be written, a record cannot be
 * appended) must stop every worker before it starts another request, and the
 * lock must outlive every request still in flight. Fake clients only; the
 * write failures are injected through a pass-through mock of `node:fs`.
 */

const fsControl = vi.hoisted(() => ({
  /** Decides, per call, whether a `renameSync` fails. */
  failRename: (): boolean => false,
  /** Decides, per call, whether an `appendFileSync` fails. */
  failAppend: (): boolean => false,
  /** Decides, per call, whether an `fsyncSync` fails. */
  failFsync: (): boolean => false,
  /** Called when an injected failure is thrown. */
  onFail: (): void => undefined,
  /** The syncs and renames made, in order. */
  calls: [] as string[],
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const wrapped = {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsControl.failRename()) {
        fsControl.onFail()
        throw new Error('EPERM: rename refused (test)')
      }
      fsControl.calls.push('rename')
      return actual.renameSync(...args)
    },
    fsyncSync: (handle: number) => {
      if (fsControl.failFsync()) throw new Error('EIO: fsync refused (test)')
      fsControl.calls.push('fsync')
      return actual.fsyncSync(handle)
    },
    appendFileSync: (...args: Parameters<typeof actual.appendFileSync>) => {
      if (fsControl.failAppend()) {
        fsControl.onFail()
        throw new Error('ENOSPC: append refused (test)')
      }
      return actual.appendFileSync(...args)
    },
  }
  return { ...wrapped, default: wrapped }
})

const EVAL_DIR = path.resolve(__dirname, '../../../../evals/cy')
const KEY = 'test-key-not-real'
const SEND_MS = 5
const CONCURRENCY = 4
const TASKS = 12
const PRICE: ModelPrice = {
  verified: '2031-01',
  inputPerMTok: 1,
  outputPerMTok: 1,
  cacheWritePerMTok: 1,
  cacheReadPerMTok: 1,
}
const REQUEST: ModelRequest = {
  model: 'm',
  instructions: [],
  messages: [],
  tools: {},
  maxOutputTokens: 10,
  estimatedInputTokens: 10,
}
const RESPONSE: ModelResponse = {
  text: 'ok',
  toolCalls: [],
  finishReason: 'stop',
  rawFinishReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
}

interface DiskLedger {
  readonly open: readonly { id: string }[]
  readonly entries: readonly { id: string }[]
  readonly blocked?: { reason: string; entryId: string }
}

function readDisk(filePath: string): DiskLedger {
  return JSON.parse(readFileSync(filePath, 'utf8')) as DiskLedger
}

function tasks(count: number): EvalTask[] {
  return Array.from({ length: count }, (_, i) => ({ key: `t${i}`, meta: {}, request: REQUEST }))
}

/** A run over a real ledger file with a fake client that counts what it is asked to send. */
function harness(): {
  filePath: string
  lockPath: string
  ledger: SpendLedger
  client: EvalClient
  state: { sends: number; inFlight: number; sendsAtFail: number; lockAtEverySettle: boolean }
  onResolve: { fn: (n: number) => void }
} {
  const filePath = path.join(mkdtempSync(path.join(tmpdir(), 'cy-abort-')), 'ledger.json')
  const lockPath = `${filePath}.lock`
  const ledger = openLedger({ capUsd: 100, prices: { m: PRICE }, filePath })
  const state = { sends: 0, inFlight: 0, sendsAtFail: -1, lockAtEverySettle: true }
  const onResolve: { fn: (n: number) => void } = { fn: () => undefined }
  fsControl.onFail = () => {
    if (state.sendsAtFail < 0) state.sendsAtFail = state.sends
  }
  const client: EvalClient = {
    send: async () => {
      state.sends += 1
      const n = state.sends
      state.inFlight += 1
      await new Promise((resolve) => setTimeout(resolve, SEND_MS))
      state.inFlight -= 1
      if (!existsSync(lockPath)) state.lockAtEverySettle = false
      onResolve.fn(n)
      return RESPONSE
    },
  }
  return { filePath, lockPath, ledger, client, state, onResolve }
}

beforeEach(() => {
  fsControl.failRename = () => false
  fsControl.failAppend = () => false
  fsControl.failFsync = () => false
  fsControl.onFail = () => undefined
  fsControl.calls.length = 0
})

describe('runTasks when a write outside a request throws', () => {
  it('stops every worker when the ledger cannot persist a settle, and settles what is in flight', async () => {
    const h = harness()
    let failNext = false
    // The first answer's settle is the next ledger write.
    h.onResolve.fn = (n) => {
      if (n === 1) failNext = true
    }
    fsControl.failRename = () => {
      const fail = failNext
      failNext = false
      return fail
    }
    const outcome = await runTasks({
      tasks: tasks(TASKS),
      client: h.client,
      ledger: h.ledger,
      concurrency: CONCURRENCY,
      maxRetries: 1,
    })
    expect(outcome.aborted).toContain('EPERM: rename refused (test)')
    // Nothing was started after the failure, and nothing is still in flight.
    expect(h.state.sendsAtFail).toBe(CONCURRENCY)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(h.state.inFlight).toBe(0)
    expect(outcome.sent).toBe(CONCURRENCY)
    expect(h.state.lockAtEverySettle).toBe(true)
    expect(existsSync(h.lockPath)).toBe(true)
    // One entry per answered request, the failed write's included; the block is on disk.
    const disk = readDisk(h.filePath)
    expect(disk.entries.map((entry) => entry.id).sort()).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(disk.open).toEqual([])
    expect(disk.blocked).toEqual({ reason: 'the ledger could not be written', entryId: 'r1' })
    expect(h.ledger.close()).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
    expect(readLedger({ capUsd: 100, prices: { m: PRICE }, filePath: h.filePath }).blocked).toEqual(
      disk.blocked,
    )
  })

  it('stops every worker when the ledger cannot persist a reservation, which is never sent', async () => {
    const h = harness()
    let failNext = false
    fsControl.failRename = () => {
      const fail = failNext
      failNext = false
      return fail
    }
    const outcome = await runTasks({
      tasks: tasks(TASKS),
      client: h.client,
      ledger: h.ledger,
      concurrency: CONCURRENCY,
      maxRetries: 1,
      // The first record's worker reserves its next request right after this.
      onRecord: (record) => {
        if (record.key === 't0') failNext = true
      },
    })
    expect(outcome.aborted).toContain('EPERM: rename refused (test)')
    expect(h.state.sendsAtFail).toBe(CONCURRENCY)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(outcome.sent).toBe(CONCURRENCY)
    expect(h.state.inFlight).toBe(0)
    expect(h.state.lockAtEverySettle).toBe(true)
    expect(outcome.records).toHaveLength(CONCURRENCY)
    const disk = readDisk(h.filePath)
    expect(disk.entries).toHaveLength(CONCURRENCY)
    expect(disk.blocked).toEqual({ reason: 'the ledger could not be written', entryId: 'r5' })
    h.ledger.close()
  })

  it('stops every worker when a record cannot be appended, sends no retry, and does not block', async () => {
    const h = harness()
    let failed = false
    const client: EvalClient = {
      send: async (request) => {
        // The third request fails after the append error: its retry must not be sent.
        if (h.state.sends === 2) {
          h.state.sends += 1
          await new Promise((resolve) => setTimeout(resolve, SEND_MS))
          throw new Error('503 (test)')
        }
        return h.client.send(request)
      },
    }
    const outcome = await runTasks({
      tasks: tasks(TASKS),
      client,
      ledger: h.ledger,
      concurrency: CONCURRENCY,
      maxRetries: 1,
      onRecord: () => {
        if (failed) return
        failed = true
        fsControl.onFail()
        throw new Error('ENOSPC: append refused (test)')
      },
    })
    expect(outcome.aborted).toBe('ENOSPC: append refused (test)')
    expect(h.state.sendsAtFail).toBe(CONCURRENCY)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(outcome.sent).toBe(CONCURRENCY)
    expect(h.state.inFlight).toBe(0)
    expect(outcome.records.filter((record) => record.error !== undefined)).toHaveLength(1)
    const disk = readDisk(h.filePath)
    expect(disk.entries).toHaveLength(CONCURRENCY)
    expect(disk.open).toEqual([])
    expect(disk.blocked).toBeUndefined()
    h.ledger.close()
  })

  it('keeps the lock when the ledger cannot be written even at close', () => {
    const h = harness()
    fsControl.failRename = () => true
    expect(() => h.ledger.reserve('m', 'a', 10, 10)).toThrow('could not be written')
    // Blocked in memory: nothing more is reserved.
    fsControl.failRename = () => true
    expect(h.ledger.reserve('m', 'b', 10, 10)).toBeNull()
    expect(h.ledger.close()).toBe(false)
    expect(existsSync(h.lockPath)).toBe(true)
    // The write works again: the marker reaches the disk and the lock goes.
    fsControl.failRename = () => false
    expect(h.ledger.close()).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
    expect(readDisk(h.filePath).blocked).toEqual({
      reason: 'the ledger could not be written',
      entryId: 'r1',
    })
  })

  it('releases the lock when the very first write of a new ledger fails', () => {
    const filePath = path.join(mkdtempSync(path.join(tmpdir(), 'cy-abort-')), 'ledger.json')
    fsControl.failRename = () => true
    expect(() => openLedger({ capUsd: 100, prices: { m: PRICE }, filePath })).toThrow(
      'could not be written',
    )
    expect(existsSync(`${filePath}.lock`)).toBe(false)
  })
})

describe('a reservation is settled once and never sent unwritten', () => {
  const USAGE = RESPONSE.usage
  const OPTIONS = { capUsd: 100, prices: { m: PRICE } }

  it('adds no second entry when a reservation is settled twice', () => {
    const h = harness()
    const reservation = h.ledger.reserve('m', 'a', 10, 10)!
    const first = h.ledger.settle(reservation, USAGE)
    // A second settle, e.g. with no usage, would charge the worst case on top.
    expect(h.ledger.settle(reservation, undefined)).toBe(first)
    expect(h.ledger.entries).toHaveLength(1)
    expect(h.ledger.spentUsd).toBe(first.costMicroUsd / 1_000_000)
    h.ledger.close()
    expect(readDisk(h.filePath).entries).toHaveLength(1)
  })

  it('keeps the one entry when the write inside settle throws and the caller settles again', () => {
    const h = harness()
    const reservation = h.ledger.reserve('m', 'a', 10, 10)!
    fsControl.failRename = () => true
    expect(() => h.ledger.settle(reservation, USAGE)).toThrow('could not be written')
    fsControl.failRename = () => false
    const again = h.ledger.settle(reservation, undefined)
    expect(again.basis).toBe('usage')
    expect(h.ledger.entries).toHaveLength(1)
    expect(h.ledger.reservedUsd).toBe(0)
    expect(h.ledger.close()).toBe(true)
    const disk = readDisk(h.filePath)
    expect(disk.entries.map((entry) => entry.id)).toEqual(['r1'])
    expect(disk.open).toEqual([])
  })

  it('refuses to settle a reservation this ledger never made', () => {
    const h = harness()
    expect(() =>
      h.ledger.settle({ id: 'r99', model: 'm', label: 'x', worstCaseMicroUsd: 1 }, USAGE),
    ).toThrow('r99 is not open')
    expect(h.ledger.entries).toHaveLength(0)
    h.ledger.close()
  })

  it('keeps a reservation whose write failed as charged: it is not handed out, and the next run pays it in full', () => {
    const h = harness()
    fsControl.failRename = () => true
    // Thrown, not returned: there is nothing to send with.
    expect(() => h.ledger.reserve('m', 'a', 10, 10)).toThrow('could not be written')
    fsControl.failRename = () => false
    const held = h.ledger.worstCaseUsd('m', 10, 10)
    expect(h.ledger.reservedUsd).toBe(held)
    expect(h.ledger.close()).toBe(true)
    expect(readDisk(h.filePath).open.map((open) => open.id)).toEqual(['r1'])
    const next = readLedger({ ...OPTIONS, filePath: h.filePath })
    expect(next.spentUsd).toBe(held)
    expect(next.entries.at(-1)).toMatchObject({ id: 'r1', reason: 'left open by an earlier run' })
  })
})

describe('the ledger file is synced to disk around its rename', () => {
  it('syncs the temp file before the rename and the directory after it', () => {
    const h = harness()
    fsControl.calls.length = 0
    expect(h.ledger.reserve('m', 'a', 10, 10)).not.toBeNull()
    expect(fsControl.calls).toEqual(['fsync', 'rename', 'fsync'])
    expect(existsSync(`${h.filePath}.tmp`)).toBe(false)
    h.ledger.close()
  })

  it('does not rename a temp file it could not sync: the write fails and blocks', () => {
    const h = harness()
    fsControl.calls.length = 0
    fsControl.failFsync = () => true
    expect(() => h.ledger.reserve('m', 'a', 10, 10)).toThrow('could not be written')
    expect(fsControl.calls).toEqual([])
    expect(h.ledger.blocked?.reason).toBe('the ledger could not be written')
    fsControl.failFsync = () => false
    expect(h.ledger.close()).toBe(true)
  })

  it('accepts a directory that cannot be synced: the rename stands', () => {
    const h = harness()
    let syncs = 0
    // The second sync of a write is the directory's (refused on some platforms).
    fsControl.failFsync = () => {
      syncs += 1
      return syncs === 2
    }
    expect(h.ledger.reserve('m', 'a', 10, 10)).not.toBeNull()
    expect(h.ledger.blocked).toBeUndefined()
    expect(readDisk(h.filePath).open).toHaveLength(1)
    h.ledger.close()
  })
})

describe('the CLI when a write outside a request throws', () => {
  const CONFIG: EvalConfig = {
    ...EVAL_CONFIG,
    capUsd: 100,
    maxOutputTokens: 100,
    graderMaxOutputTokens: 100,
    concurrency: CONCURRENCY,
    maxRetries: 1,
    repeats: 1,
    measureModel: 'm',
    graderModel: 'm',
    sweepModels: ['m'],
    prices: { m: PRICE },
  }
  const PROC: ProcessHooks = {
    pid: 4242,
    once: () => undefined,
    off: () => undefined,
    exit: () => undefined,
  }

  function cli(): {
    results: string
    lockPath: string
    lines: string[]
    state: { sends: number; lockAtEverySettle: boolean; sendsAtFail: number }
    run: (...argv: string[]) => Promise<number>
    deps: (argv: readonly string[]) => Parameters<typeof main>[0]
  } {
    const results = mkdtempSync(path.join(tmpdir(), 'cy-abort-cli-'))
    const lockPath = path.join(results, 'ledger.json.lock')
    const lines: string[] = []
    const state = { sends: 0, lockAtEverySettle: true, sendsAtFail: -1 }
    fsControl.onFail = () => {
      if (state.sendsAtFail < 0) state.sendsAtFail = state.sends
    }
    const client: EvalClient = {
      send: async () => {
        state.sends += 1
        await new Promise((resolve) => setTimeout(resolve, SEND_MS))
        if (!existsSync(lockPath)) state.lockAtEverySettle = false
        return RESPONSE
      },
    }
    const deps = (argv: readonly string[]): Parameters<typeof main>[0] => ({
      argv: withVerifiedMeasurement([...argv, '--results', results], CONFIG),
      env: { CY_EVAL_ANTHROPIC_KEY: KEY },
      out: (line) => lines.push(line),
      createClient: () => client,
      evalDir: EVAL_DIR,
      proc: PROC,
      config: CONFIG,
    })
    return { results, lockPath, lines, state, deps, run: (...argv) => main(deps(argv)) }
  }

  it('plans a confirmed run under the lock, so turns another run recorded meanwhile are not sent again', async () => {
    const done = cli()
    expect(await done.run('sweep', '--confirm-spend')).toBe(0)
    const turns = done.state.sends
    expect(turns).toBeGreaterThan(0)
    const h = cli()
    // The other run finishes after this one printed its plan and before it holds the lock:
    // the key is read between the two.
    const env = {
      get CY_EVAL_ANTHROPIC_KEY(): string {
        for (const file of ['ledger.json', 'turns.jsonl']) {
          copyFileSync(path.join(done.results, file), path.join(h.results, file))
        }
        return KEY
      },
    }
    expect(await main({ ...h.deps(['sweep', '--confirm-spend']), env })).toBe(0)
    expect(h.lines).toContain(`Planned requests: ${turns} (at most ${turns * 2} with retries)`)
    expect(h.lines).toContain(
      'Planned again under the lock: 0 request(s) to send (the results directory changed after the plan above).',
    )
    expect(h.state.sends).toBe(0)
    expect(h.lines).toContain('Sweep: 0 turn(s) recorded, 0 failed.')
    expect(existsSync(h.lockPath)).toBe(false)
  })

  it('says how many requests were sent, exits 1 and releases the lock only after the last settle', async () => {
    const h = cli()
    let appends = 0
    fsControl.failAppend = () => {
      appends += 1
      return appends === 1
    }
    expect(await h.run('sweep', '--confirm-spend')).toBe(EXIT_REFUSED)
    expect(h.state.sendsAtFail).toBe(CONCURRENCY)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(h.state.lockAtEverySettle).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
    const stop = h.lines.find((line) => line.startsWith('Stopped:'))
    expect(stop).toContain('ENOSPC: append refused (test)')
    expect(stop).toContain(`${CONCURRENCY} request(s) had been sent`)
    expect(stop).not.toContain('blocked')
    expect(readDisk(path.join(h.results, 'ledger.json')).entries).toHaveLength(CONCURRENCY)
  })

  it('blocks the directory when the ledger could not be written, and a later run is refused', async () => {
    const h = cli()
    let renames = 0
    // 1: the new ledger; 2 to 9: the first four cases, each held and then reserved; 10: the first settle.
    const FIRST_SETTLE = 10
    fsControl.failRename = () => {
      renames += 1
      return renames === FIRST_SETTLE
    }
    expect(await h.run('sweep', '--confirm-spend')).toBe(EXIT_REFUSED)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(h.state.lockAtEverySettle).toBe(true)
    expect(existsSync(h.lockPath)).toBe(false)
    const stop = h.lines.find((line) => line.startsWith('Stopped:'))
    expect(stop).toContain(`${CONCURRENCY} request(s) had been sent`)
    expect(stop).toContain('is now blocked')
    const file = path.join(h.results, 'ledger.json')
    expect(readDisk(file).blocked?.reason).toBe('the ledger could not be written')
    h.lines.length = 0
    expect(await h.run('sweep')).toBe(EXIT_REFUSED)
    expect(h.lines.at(-1)).toContain('is blocked: the ledger could not be written')
    expect(h.lines.at(-1)).toContain('compare the ledger with the usage the provider reports')
  })

  it('leaves the lock in place when the ledger cannot be written at the end either', async () => {
    const h = cli()
    let renames = 0
    const FIRST_SETTLE = 10
    fsControl.failRename = () => {
      renames += 1
      return renames >= FIRST_SETTLE
    }
    expect(await h.run('sweep', '--confirm-spend')).toBe(EXIT_REFUSED)
    expect(h.state.sends).toBe(CONCURRENCY)
    expect(existsSync(h.lockPath)).toBe(true)
    expect(h.lines.at(-1)).toContain('is left in place')
    fsControl.failRename = () => false
    h.lines.length = 0
    expect(await h.run('sweep', '--confirm-spend')).toBe(EXIT_REFUSED)
    expect(h.lines.at(-1)).toContain('Another run holds')
  })
})
