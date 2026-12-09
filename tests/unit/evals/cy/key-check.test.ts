// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { EXIT_OK, main, type ProcessHooks } from '../../../../evals/cy/cli'
import { API_KEY_ENV } from '../../../../evals/cy/config'
import {
  EXIT_KEY_CHECK_CLEAN,
  EXIT_KEY_CHECK_NOT_RUN,
  EXIT_KEY_FOUND,
  KEY_PREFIX_LENGTH,
  MIN_KEY_LENGTH,
  runKeyCheck,
} from '../../../../evals/cy/key-check'

/**
 * `key-check`: before record files are committed, is the key, or its first
 * characters, in any file of a directory? Every test hands the function a fake
 * value through its `env` argument: the real variable is never read, and the
 * tests pass with it unset.
 */

/** Invented for these tests and shaped like nothing real. */
const FAKE_KEY = 'not-a-real-key-0123456789-abcdefghijklmnopqrstuvwxyz'
const FAKE_PREFIX = FAKE_KEY.slice(0, KEY_PREFIX_LENGTH)
/** A line of a record file that must never be printed, with the key in the middle of it. */
const SURROUNDING_TEXT = 'reply text that stays in the file'
const NO_PROC: ProcessHooks = {
  pid: 4242,
  once: () => undefined,
  off: () => undefined,
  exit: () => undefined,
}

interface Check {
  readonly code: number
  readonly lines: string[]
  readonly text: string
}

/** A new directory holding `files` (relative path to content), parents made as needed. */
function directory(files: Record<string, string | Buffer> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cy-key-check-'))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), content)
  }
  return dir
}

/** Runs the check with `key` as the variable's value; `null` leaves the variable out of the environment. */
function check(args: readonly string[], key: string | null = FAKE_KEY): Check {
  const lines: string[] = []
  const env = key === null ? {} : { [API_KEY_ENV]: key }
  const code = runKeyCheck({ env, out: (line) => lines.push(line), args })
  return { code, lines, text: lines.join('\n') }
}

describe('cy-eval key-check: a directory with no trace of the key', () => {
  it('exits 0 and says how many files it searched', () => {
    const dir = directory({
      'turns.jsonl': '{"key":"turn:a:b:1","text":"hello"}\n',
      'ledger.json': '{"version":2}\n',
      'nested/deeper/grades.jsonl': '{"status":"graded"}\n',
    })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_CHECK_CLEAN)
    expect(result.text).toContain('Key check passed')
    expect(result.text).toContain('3 file(s)')
  })

  it('does not take a later part of the key, or fewer than its first 16 characters, for a match', () => {
    const dir = directory({
      'tail.txt': FAKE_KEY.slice(1),
      'short.txt': FAKE_KEY.slice(0, KEY_PREFIX_LENGTH - 1),
    })

    expect(check([dir]).code).toBe(EXIT_KEY_CHECK_CLEAN)
  })
})

describe('cy-eval key-check: a directory that holds the key', () => {
  it('exits 1 for the whole key and names the file, in a directory below the one given', () => {
    const dir = directory({
      'clean.jsonl': '{"text":"nothing here"}\n',
      'run-1/turns.jsonl': `{"text":"first"}\n{"text":"${SURROUNDING_TEXT} ${FAKE_KEY} more"}\n`,
    })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines).toContain(`  ${path.join('run-1', 'turns.jsonl')}: the whole key`)
    expect(result.text).toContain('Key check FAILED: 1 of 2 file(s)')
    expect(result.text).not.toContain('clean.jsonl')
  })

  it('exits 1 for the first 16 characters alone, and says it is not the whole key', () => {
    const dir = directory({ 'error.log': `401 for key ${FAKE_PREFIX}... (cut short)` })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines).toContain('  error.log: the first 16 characters')
    expect(result.text).toContain('Key check FAILED: 1 of 1 file(s)')
  })

  it('counts every file that matches and lists them in name order', () => {
    const dir = directory({
      'b.txt': FAKE_PREFIX,
      'a.txt': FAKE_KEY,
      'c.txt': 'clean',
    })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines.filter((line) => line.startsWith('  '))).toEqual([
      '  a.txt: the whole key',
      '  b.txt: the first 16 characters',
    ])
    expect(result.text).toContain('Key check FAILED: 2 of 3 file(s)')
  })

  it('finds the key among bytes that are not text', () => {
    const dir = directory({
      'blob.bin': Buffer.concat([
        Buffer.from([0xff, 0xfe, 0x00, 0x80]),
        Buffer.from(FAKE_KEY),
        Buffer.from([0x00, 0xc3]),
      ]),
    })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines).toContain('  blob.bin: the whole key')
  })

  it('finds the key when the variable carries white space around it, as the harness reads it', () => {
    const dir = directory({ 'turns.jsonl': FAKE_KEY })

    expect(check([dir], `  ${FAKE_KEY}\n`).code).toBe(EXIT_KEY_FOUND)
  })

  it('exits 1 for a file whose name holds the key, and prints that name with a marker in its place', () => {
    const dir = directory({ [`dump-${FAKE_KEY}.txt`]: 'clean content' })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines).toContain('  dump-[redacted].txt: in its name')
  })

  it('never prints the key, its first 16 characters or the line it was found on', () => {
    const dir = directory({
      'turns.jsonl': `${SURROUNDING_TEXT} ${FAKE_KEY}\n`,
      'error.log': `${SURROUNDING_TEXT} ${FAKE_PREFIX}\n`,
      [`${FAKE_PREFIX}.txt`]: FAKE_KEY,
    })

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.text).not.toContain(FAKE_PREFIX)
    expect(result.text).not.toContain(SURROUNDING_TEXT)
    expect(result.lines).toContain('  [redacted].txt: in its name, the whole key')
  })
})

describe('cy-eval key-check: when the check cannot run it exits 2, never 0', () => {
  it.each([
    ['unset', null],
    ['empty', ''],
    ['blank', '   \n'],
  ])('refuses a key variable that is %s, and names the variable', (_state, value) => {
    // The key file is there: a check that cannot look must not report a clean directory.
    const dir = directory({ 'turns.jsonl': FAKE_KEY })

    const result = check([dir], value)

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain(`${API_KEY_ENV} is not set or is blank`)
    expect(result.text).toContain('Key check did not run')
  })

  it('refuses a value too short to be a key, without printing it', () => {
    const short = FAKE_KEY.slice(0, MIN_KEY_LENGTH - 1)
    const dir = directory({ 'turns.jsonl': short })

    const result = check([dir], short)

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain(`shorter than ${MIN_KEY_LENGTH} characters`)
    expect(result.text).not.toContain(short)
    expect(result.text).not.toContain(FAKE_PREFIX)
  })

  it('accepts a key of exactly the minimum length', () => {
    const dir = directory({ 'turns.jsonl': 'clean' })

    expect(check([dir], FAKE_KEY.slice(0, MIN_KEY_LENGTH)).code).toBe(EXIT_KEY_CHECK_CLEAN)
  })

  it.each([
    ['no directory', []],
    ['two directories', ['a', 'b']],
    ['a flag', ['--confirm-spend']],
  ])('refuses %s', (_what, args) => {
    const result = check(args)

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain('Key check did not run: give exactly one directory')
  })

  it('refuses a directory that does not exist', () => {
    const missing = path.join(directory(), 'not-there')

    const result = check([missing])

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain('Key check did not run')
    expect(result.text).toContain('could not be read (ENOENT)')
  })

  it('refuses a directory with no file in it: nothing searched is not a pass', () => {
    const dir = directory()
    mkdirSync(path.join(dir, 'empty-child'))

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain('holds no file')
  })

  it('refuses a directory holding a link, which it would not follow, and names it', () => {
    const elsewhere = directory({ 'turns.jsonl': FAKE_KEY })
    const dir = directory({ 'clean.txt': 'clean' })
    symlinkSync(path.join(elsewhere, 'turns.jsonl'), path.join(dir, 'linked.jsonl'))

    const result = check([dir])

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).toContain('linked.jsonl is neither a file nor a directory')
  })

  it('prints the key in no refusal, even when the directory name holds it', () => {
    const missing = path.join(directory(), FAKE_KEY)

    const result = check([missing])

    expect(result.code).toBe(EXIT_KEY_CHECK_NOT_RUN)
    expect(result.text).not.toContain(FAKE_PREFIX)
  })
})

describe('cy-eval key-check: through the command line', () => {
  async function viaMain(
    argv: string[],
    env: Record<string, string | undefined>,
  ): Promise<Check & { clientsBuilt: number; evalDir: string }> {
    const lines: string[] = []
    let clientsBuilt = 0
    // An empty directory: key-check reads no case and no rubric, and must leave it empty.
    const evalDir = directory()
    const code = await main({
      argv,
      env,
      out: (line) => lines.push(line),
      createClient: () => {
        clientsBuilt += 1
        throw new Error('key-check must never build a client')
      },
      evalDir,
      proc: NO_PROC,
    })
    return { code, lines, text: lines.join('\n'), clientsBuilt, evalDir }
  }

  it('runs as a mode of the one recipe, builds no client and writes nothing', async () => {
    const dir = directory({ 'turns.jsonl': FAKE_KEY, 'ledger.json': '{}' })
    const before = readdirSync(dir).sort()

    const result = await viaMain(['key-check', dir], { [API_KEY_ENV]: FAKE_KEY })

    expect(result.code).toBe(EXIT_KEY_FOUND)
    expect(result.lines).toContain('  turns.jsonl: the whole key')
    expect(result.text).not.toContain(FAKE_PREFIX)
    expect(result.clientsBuilt).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(before)
    expect(readdirSync(result.evalDir)).toEqual([])
  })

  it('passes a clean directory and refuses with exit 2 when the variable is unset', async () => {
    const dir = directory({ 'turns.jsonl': 'clean' })

    expect((await viaMain(['key-check', dir], { [API_KEY_ENV]: FAKE_KEY })).code).toBe(
      EXIT_KEY_CHECK_CLEAN,
    )
    expect((await viaMain(['key-check', dir], {})).code).toBe(EXIT_KEY_CHECK_NOT_RUN)
  })

  it('is named in the usage', async () => {
    const result = await viaMain(['--help'], {})

    expect(result.code).toBe(EXIT_OK)
    expect(result.text).toContain('just cy-eval key-check <dir>')
  })
})
