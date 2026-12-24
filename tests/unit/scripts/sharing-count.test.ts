import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { countLines, shownCount } from '../../../scripts/db/sharing-count-query.mjs'

const root = path.resolve(__dirname, '../../..')
const script = path.join(root, 'scripts/db/sharing-count.mjs')
const FAILED = 'Failed: nothing was counted.\n'

const COUNTS = {
  loose: 12,
  looseFixed: 5,
  looseUnwritten: 4,
  looseLinked: 0,
  people: 1,
  manyGoogleSignIns: 7,
}

function run(env: Record<string, string>): { status: number | null; out: string; err: string } {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...env },
  })
  return { status: result.status, out: result.stdout, err: result.stderr }
}

describe('shownCount', () => {
  it.each([
    [0, '0'],
    [1, 'under 5'],
    [2, 'under 5'],
    [3, 'under 5'],
    [4, 'under 5'],
    [5, '5'],
    [1234, '1234'],
  ])('shows %i as %s', (count, shown) => {
    expect(shownCount(count)).toBe(shown)
  })

  it.each([undefined, null, -1, 1.5, Number.NaN, '3', 'a title'])('refuses %s', (value) => {
    expect(() => shownCount(value)).toThrow('not a count')
  })
})

describe('countLines', () => {
  it('names the six counts, each shown as a count', () => {
    expect(countLines(COUNTS)).toEqual([
      '1. Upcoming sessions shared more openly than their series, not fixed: 12',
      '2. Upcoming sessions shared more openly than their series, fixed: 5',
      '3. Of 1, never written since they were created: under 5',
      '4. Of 1, linked to Google: 0',
      '5. People with any of 1 or 2: under 5',
      '6. People with more than one Google sign-in: 7',
    ])
  })

  it('shows nothing else a row holds', () => {
    expect(countLines({ ...COUNTS, title: 'Evening walk' }).join('\n')).not.toContain('Evening')
  })

  it('refuses a row with a count missing', () => {
    expect(() => countLines({ ...COUNTS, people: undefined })).toThrow('not a count')
  })
})

describe('scripts/db/sharing-count.mjs without a database', () => {
  it.each([
    ['no connection string', {}],
    ['one that is not a URL', { DATABASE_URL: 'made-up-secret' }],
    // Never reached: the driver's endpoint for a loopback IP host is not a parseable URL.
    ['one it cannot reach', { DATABASE_URL: 'postgresql://u:made-up-secret@127.0.0.1:1/e2e' }],
  ])('prints one fixed line and fails with %s', (_, env) => {
    expect(run(env as Record<string, string>)).toEqual({ status: 1, out: '', err: FAILED })
  })
})

describe('.github/workflows/sharing-count.yml', () => {
  const read = (name: string): string =>
    fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8')
  const pins = (text: string): string[] =>
    [...text.matchAll(/uses: (.+)$/gm)].map((match) => match[1]!)
  const workflow = read('sharing-count.yml')

  it('is started by hand only, with no inputs', () => {
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:\n\n/m)
    expect(workflow).not.toContain('inputs')
  })

  it('refuses any branch but the default one', () => {
    const [refusal, count] = workflow.split(/^ {2}count:$/m)
    expect(refusal).toContain('if: github.ref_name != github.event.repository.default_branch')
    expect(refusal).toContain('exit 1')
    expect(refusal).not.toContain('secrets.')
    expect(count).toContain('if: github.ref_name == github.event.repository.default_branch')
    expect(count).toContain('environment: production-db')
  })

  it('reads the repository only, pins its actions as the migrations do, and restores no cache', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m)
    expect(pins(workflow)).toHaveLength(3)
    expect(pins(read('migrate.yml'))).toEqual(expect.arrayContaining(pins(workflow)))
    expect(workflow).not.toMatch(/^\s*(- )?cache\b/m)
    expect(workflow).toContain('persist-credentials: false')
  })

  it('runs the count and no other script', () => {
    expect([...workflow.matchAll(/node (\S+)/g)].map((match) => match[1])).toEqual([
      'scripts/db/sharing-count.mjs',
    ])
  })
})
