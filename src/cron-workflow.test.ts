// @vitest-environment node
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'

// Production's scheduled jobs (#405, #833): .github/workflows/cron.yml calls each
// /api/cron/* route with the CRON_SECRET bearer. The workflow is read as text and
// its one shell step is run with a stand-in `curl`, so no YAML parser is needed.

const WORKFLOW = readFileSync(resolve(process.cwd(), '.github/workflows/cron.yml'), 'utf8')
const CRON_ROUTES_DIR = resolve(process.cwd(), 'src/app/api/cron')
const SECRET = 'workflow-test-cron-secret'
const HTTP_OK = '200'
const HTTP_SERVER_ERROR = '500'
const ORIGIN_LINE = /^\s+ORIGIN: (\S+)\s*$/m

/** Every folder under src/app/api/cron that holds a route handler. */
const CRON_ROUTES: readonly string[] = readdirSync(CRON_ROUTES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .filter((entry) => existsSync(join(CRON_ROUTES_DIR, entry.name, 'route.ts')))
  .map((entry) => entry.name)
  .sort()

/** The first capture group of `pattern` in `text`; fails the test when absent. */
function capture(pattern: RegExp, text: string): string {
  const group = pattern.exec(text)?.[1]
  if (group === undefined) throw new Error(`cron.yml: no match for ${pattern}`)
  return group
}

/** How many leading spaces `line` has. */
function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

/** The `run: |` block of the workflow's only step, dedented. */
function runScript(): string {
  const lines = WORKFLOW.split('\n')
  const start = lines.findIndex((line) => /^\s+run: \|\s*$/.test(line))
  const indent = indentOf(lines[start] ?? '') + 2
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && indentOf(line) < indent) break
    body.push(line.slice(indent))
  }
  return body.join('\n')
}

/** Records its argv and stdin, writes FAKE_BODY to `--output`, prints FAKE_STATUS. */
const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_ARGV"
cat >> "$FAKE_STDIN"
out=
while [ $# -gt 0 ]; do
  if [ "$1" = --output ]; then out=$2; shift; fi
  shift
done
printf '%b' "$FAKE_BODY" > "$out"
printf '%s' "$FAKE_STATUS"
`

interface Run {
  readonly status: number | null
  readonly stdout: string
  readonly argv: string
  readonly stdin: string
  readonly summary: string
}

interface RunInputs {
  readonly secret?: string
  readonly schedule?: string
  readonly job?: string
  readonly body?: string
  readonly httpStatus?: string
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cron-workflow-'))
  writeFileSync(join(dir, 'curl'), FAKE_CURL)
  chmodSync(join(dir, 'curl'), 0o755)
  for (const name of ['argv', 'stdin', 'summary']) writeFileSync(join(dir, name), '')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run({
  secret = SECRET,
  schedule = '',
  job = '',
  body = '{}',
  httpStatus = HTTP_OK,
}: RunInputs): Run {
  const origin = capture(ORIGIN_LINE, WORKFLOW)
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', runScript()], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${dir}:${process.env.PATH}`,
      ORIGIN: origin,
      CRON_SECRET: secret,
      SCHEDULE: schedule,
      JOB: job,
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      FAKE_ARGV: join(dir, 'argv'),
      FAKE_STDIN: join(dir, 'stdin'),
      FAKE_BODY: body,
      FAKE_STATUS: httpStatus,
    },
  })
  const read = (name: string): string => readFileSync(join(dir, name), 'utf8')
  return {
    status: result.status,
    stdout: result.stdout,
    argv: read('argv'),
    stdin: read('stdin'),
    summary: read('summary'),
  }
}

/** The cron routes a run called, in order. */
function calledRoutes(argv: string): readonly string[] {
  return [...argv.matchAll(/\/api\/cron\/([a-z-]+)/g)].map((match) => match[1] ?? '')
}

describe('cron.yml schedules', () => {
  it('runs the daily OAuth sweep and the weekly conversation clean-up, nothing else', () => {
    const schedules = [...WORKFLOW.matchAll(/^\s+- cron: '([^']+)' # .*\/api\/cron\/([a-z-]+)$/gm)]
    expect(schedules.map((match) => [match[1], match[2]])).toEqual([
      ['30 3 * * *', 'oauth-sweep'],
      ['0 3 * * 0', 'cleanup-conversations'],
    ])
    expect(WORKFLOW.match(/- cron:/g)).toHaveLength(2)
  })

  it('calls only the OAuth sweep on the daily schedule', () => {
    const result = run({ schedule: '30 3 * * *' })
    expect(result.status).toBe(0)
    expect(calledRoutes(result.argv)).toEqual(['oauth-sweep'])
  })

  it('calls only the conversation clean-up on the weekly schedule', () => {
    const result = run({ schedule: '0 3 * * 0' })
    expect(result.status).toBe(0)
    expect(calledRoutes(result.argv)).toEqual(['cleanup-conversations'])
  })

  it('fails on a schedule it has no route for, calling nothing', () => {
    const result = run({ schedule: '0 0 * * *' })
    expect(result.status).toBe(1)
    expect(result.argv).toBe('')
  })

  it('calls the canonical origin', () => {
    expect(capture(ORIGIN_LINE, WORKFLOW)).toBe(SITE_URL)
    expect(run({ schedule: '30 3 * * *' }).argv).toContain(`${SITE_URL}/api/cron/oauth-sweep`)
  })
})

describe('cron.yml route whitelist', () => {
  it('names exactly the route folders under src/app/api/cron', () => {
    expect(CRON_ROUTES.length).toBeGreaterThan(0)
    const whitelist = capture(/case "\$route" in\s*\n\s*([a-z| -]+)\) ;;/, WORKFLOW)
    expect(
      whitelist
        .split('|')
        .map((route) => route.trim())
        .sort(),
    ).toEqual(CRON_ROUTES)
    const options = capture(/options: \[([^\]]+)\]/, WORKFLOW)
    const choices = options.split(',').map((option) => option.trim())
    expect(choices.filter((choice) => choice !== 'all').sort()).toEqual(CRON_ROUTES)
  })

  it('calls every route on a manual run of all', () => {
    const result = run({ job: 'all' })
    expect(result.status).toBe(0)
    expect([...calledRoutes(result.argv)].sort()).toEqual(CRON_ROUTES)
  })

  it.each(CRON_ROUTES)('calls %s alone on a manual run of it', (route) => {
    const result = run({ job: route })
    expect(result.status).toBe(0)
    expect(calledRoutes(result.argv)).toEqual([route])
  })

  it('refuses a route outside the whitelist, calling nothing', () => {
    const result = run({ job: 'nope' })
    expect(result.status).toBe(1)
    expect(result.argv).toBe('')
  })
})

describe('cron.yml secret handling', () => {
  it('fails without calling anything when the CRON_SECRET secret is missing', () => {
    const result = run({ secret: '', job: 'all' })
    expect(result.status).toBe(1)
    expect(result.argv).toBe('')
    expect(result.stdout).toMatch(/^::error::The CRON_SECRET repository secret is not set/m)
  })

  it('sends the secret as a Bearer header on stdin, never in argv', () => {
    const result = run({ job: 'oauth-sweep' })
    expect(result.stdin).toBe(`Authorization: Bearer ${SECRET}\n`)
    expect(result.argv).not.toContain(SECRET)
    expect(result.stdout).not.toContain(SECRET)
  })
})

describe('cron.yml output', () => {
  it('logs the status and the job counts on one line', () => {
    const result = run({ job: 'oauth-sweep', body: '{"codes":1,"tokens":2}' })
    expect(result.stdout).toBe('/api/cron/oauth-sweep → HTTP 200 {"codes":1,"tokens":2}\n')
    expect(result.summary).toBe(result.stdout)
  })

  it('never lets the response body start a line, so it cannot issue a workflow command', () => {
    const body = '{}\\n::warning::injected\\r\\n::add-mask::x\\x1b[31m\\n'
    const result = run({ job: 'all', body })
    expect(result.status).toBe(0)
    const lines = result.stdout.split('\n').filter((line) => line !== '')
    expect(lines).toHaveLength(CRON_ROUTES.length)
    for (const line of lines) expect(line).toMatch(/^\/api\/cron\/[a-z-]+ → HTTP 200 /)
    expect(result.stdout).not.toMatch(/[\r\x1b]/)
  })

  it('fails the run and flags the route on a non-2xx answer', () => {
    const result = run({ job: 'oauth-sweep', httpStatus: HTTP_SERVER_ERROR })
    expect(result.status).toBe(1)
    expect(result.stdout).toMatch(/^::error::\/api\/cron\/oauth-sweep answered HTTP 500$/m)
  })
})

describe('cron.yml permissions', () => {
  it('grants the token no permissions and checks nothing out', () => {
    expect(WORKFLOW).toMatch(/^permissions: \{\}$/m)
    expect(WORKFLOW).not.toMatch(/^\s+contents:/m)
    expect(WORKFLOW).not.toMatch(/\buses:/)
  })
})
