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

/** The process module as an import names it, with or without the `node:` prefix, in any quote. */
const PROCESS_MODULE = String.raw`['"\`](?:node:)?process['"\`]`
const ENV_IN_BRACES = String.raw`\{[^}]*\benv\b[^}]*\}`

/**
 * The forms that reach the process environment. `process` itself is not one
 * (`process.pid` is fine); a handle on the whole module is, because `env` hangs
 * off it. A process object copied to another name first is beyond a text check.
 */
const PROCESS_ENV_FORMS: readonly RegExp[] = [
  // process.env, process?.env, and the member on the next line
  /(?<![\w$.])process\s*\??\.\s*env\b/,
  // process['env'], process["env"], process[`env`], process?.['env']
  /(?<![\w$.])process\s*(?:\?\.)?\s*\[\s*['"`]env['"`]\s*\]/,
  // import { env } from 'node:process', renamed, among others or beside the default
  new RegExp(String.raw`\bimport\s*(?:[\w$]+\s*,\s*)?${ENV_IN_BRACES}\s*from\s*${PROCESS_MODULE}`),
  // const { env } = process
  new RegExp(String.raw`${ENV_IN_BRACES}\s*=\s*process\b`),
  // import * as proc from 'node:process'
  new RegExp(String.raw`\bimport\s*\*\s*as\s+[\w$]+\s+from\s*${PROCESS_MODULE}`),
  // require('node:process'), import('process')
  new RegExp(String.raw`\b(?:require|import)\s*\(\s*${PROCESS_MODULE}\s*\)`),
]

/** Whether a source text reaches the process environment, in any of the forms above. */
function touchesProcessEnv(source: string): boolean {
  return PROCESS_ENV_FORMS.some((form) => form.test(source))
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
    expect(evalFiles().filter((file) => touchesProcessEnv(read(file)))).toEqual(ENTRY_SHIMS)
  })

  it.each([
    ['the plain member', 'const key = process.env.SOME_NAME'],
    ['optional chaining', 'const key = process?.env.SOME_NAME'],
    ['a member on the next line', 'const key = process\n  .env.SOME_NAME'],
    ['a single-quoted index', "const key = process['env'].SOME_NAME"],
    ['a double-quoted index', 'const key = process["env"].SOME_NAME'],
    ['a template-quoted index', 'const key = process[`env`].SOME_NAME'],
    ['an index after optional chaining', "const key = process?.['env'].SOME_NAME"],
    ['a named import from node:process', "import { env } from 'node:process'"],
    ['a named import from process', 'import { env } from "process"'],
    ['a renamed import', "import { env as vars } from 'node:process'"],
    ['a named import among others', "import { pid, env } from 'node:process'"],
    ['a named import beside the default', "import process, { env } from 'node:process'"],
    [
      'the imported process object and its member',
      "import process from 'node:process'\nconst key = process.env.SOME_NAME",
    ],
    ['the member taken out by name', 'const { env } = process'],
    ['the member taken out among others', 'const { pid, env: vars } = process'],
    ['the whole module under another name', "import * as proc from 'node:process'"],
    ['the module required', "const proc = require('node:process')"],
    ['the module imported at run time', "const proc = await import('process')"],
  ])('finds the process environment reached through %s', (_form, source) => {
    expect(touchesProcessEnv(source)).toBe(true)
  })

  it.each([
    ['the process id', '{ pid: process.pid, startedAt: new Date().toISOString() }'],
    [
      'the imported process object used for its id',
      "import process from 'node:process'\nconst id = process.pid",
    ],
    ['another named import', "import { pid } from 'node:process'"],
    ['an environment handed in as an argument', 'const key = deps.env[API_KEY_ENV]'],
    [
      'a module of the same name elsewhere',
      "import { env } from './environment'\nimport process from 'node:process'",
    ],
    ['the words in a comment', '/** reads its default variable from the process environment */'],
    ['a longer name', 'const where = subprocess.env_file + process.environment'],
  ])('leaves %s alone', (_form, source) => {
    expect(touchesProcessEnv(source)).toBe(false)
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

  it('never turns certificate checking off, in a recipe or in the harness', () => {
    const justfile = readFileSync(path.join(REPO_ROOT, 'justfile'), 'utf8')
    const TLS_OFF = /NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized|--insecure-http-parser/

    expect(justfile).not.toMatch(TLS_OFF)
    expect(evalFiles().filter((file) => TLS_OFF.test(read(file)))).toEqual([])
  })
})

describe('cy-eval recipes: an argument reaches the script as it was typed', () => {
  const justfile = readFileSync(path.join(REPO_ROOT, 'justfile'), 'utf8')

  it('pastes no argument into a shell line: a space, a quote or a `$(...)` in one is never run', () => {
    expect(justfile).not.toContain('{{')
  })

  it('hands the export every argument as its own quoted positional parameter, so --help reaches it', () => {
    // Variadic: `just cy-eval-export --help` is one argument, and just must not ask for a second.
    expect(justfile).toContain(
      '\n[positional-arguments]\ncy-eval-export *args:\n    @node evals/cy/export-chats.mjs "$@"\n\n',
    )
  })

  it('runs each entry shim with "$@" and nothing else after it', () => {
    const shimLines = justfile.split('\n').filter((line) => /^\s.*evals\/cy\//.test(line))

    expect(shimLines).toHaveLength(2)
    for (const line of shimLines) {
      expect(line).toMatch(/^ {4}@?node evals\/cy\/[\w-]+\.mjs "\$@"$/)
    }
  })

  it('never expands a shell parameter outside double quotes', () => {
    // `$@`, `$*` or `$1` bare would split an argument at its spaces and expand what is in it.
    // Three recipes forward arguments: cy-eval, cy-eval-export and e2e (--shard in CI).
    const parameters = justfile.match(/.?\$[@*\d]"?/g) ?? []

    expect(parameters).toEqual(['"$@"', '"$@"', '"$@"'])
  })
})
