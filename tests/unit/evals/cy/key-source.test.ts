// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { API_KEY_ENV } from '../../../../evals/cy/config'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const EVAL_DIR = path.join(REPO_ROOT, 'evals/cy')
/** The names other tooling in a session reads its own credentials from. */
const AMBIENT_NAMES = /ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN/
/** The entry shims: the only files that hand the process environment to the code. */
const ENTRY_SHIMS = ['export-chats.mjs', 'run.mjs']

/** The default results directory: git-ignored run output, not source. */
const RESULTS_PREFIX = `results${path.sep}`

/** Every source file under `evals/cy`, fixtures included, relative to it. */
function evalFiles(): string[] {
  return readdirSync(EVAL_DIR, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(EVAL_DIR, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith(RESULTS_PREFIX))
    .sort()
}

function read(file: string): string {
  return readFileSync(path.join(EVAL_DIR, file), 'utf8')
}

describe('cy-eval: where the key may come from, read off the source', () => {
  it('reads its key from CY_EVAL_ANTHROPIC_KEY', () => {
    expect(API_KEY_ENV).toBe('CY_EVAL_ANTHROPIC_KEY')
  })

  it('names no ambient key or token variable in any file under evals/cy', () => {
    const files = evalFiles()
    expect(files).toContain('cli.ts')
    expect(files).toContain('client.ts')
    expect(files).toContain('run.mjs')

    expect(files.filter((file) => AMBIENT_NAMES.test(read(file)))).toEqual([])
  })

  it('spells the key variable in one module only, so there is one name to change', () => {
    expect(evalFiles().filter((file) => read(file).includes(API_KEY_ENV))).toEqual(['config.ts'])
  })

  it('touches the process environment only in the entry shims', () => {
    expect(evalFiles().filter((file) => read(file).includes('process.env'))).toEqual(ENTRY_SHIMS)
  })

  it('keeps the key out of the justfile recipes: no variable is passed, echoed or loaded from a file', () => {
    const justfile = readFileSync(path.join(REPO_ROOT, 'justfile'), 'utf8')

    expect(justfile).not.toContain(API_KEY_ENV)
    expect(justfile).not.toMatch(AMBIENT_NAMES)
    expect(justfile).not.toMatch(/dotenv/)
    // The whole recipe: plain `node` on the entry shim, with no variable set, no env file and no echo.
    expect(justfile).toContain(
      '\n[positional-arguments]\ncy-eval *args:\n    node evals/cy/run.mjs "$@"\n\n',
    )
  })
})

describe('cy-eval recipes: an argument reaches the script as it was typed', () => {
  const justfile = readFileSync(path.join(REPO_ROOT, 'justfile'), 'utf8')

  it('pastes no argument into a shell line: a space, a quote or a `$(...)` in one is never run', () => {
    expect(justfile).not.toContain('{{')
  })

  it('hands the export its two arguments as two positional parameters, each quoted', () => {
    expect(justfile).toContain(
      '\n[positional-arguments]\ncy-eval-export email out:\n    @node evals/cy/export-chats.mjs "$1" "$2"\n\n',
    )
  })
})
