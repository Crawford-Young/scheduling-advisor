import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { countLines, shownCount } from '../../../scripts/db/session-sharing-count-query.mjs'

const root = path.resolve(__dirname, '../../..')
const script = path.join(root, 'scripts/db/session-sharing-count.mjs')
const FAILED = 'Failed: nothing was counted.\n'

const COUNTS = {
  ordinaryDefaultSessions: 12,
  ordinaryDefaultSeries: 5,
  ordinaryOtherSessions: 4,
  ordinaryOtherSeries: 1,
  extraDateDefaultSessions: 0,
  extraDateDefaultSeries: 0,
  extraDateOtherSessions: 6,
  extraDateOtherSeries: 2,
  deselectedDefaultSessions: 10,
  deselectedDefaultSeries: 4,
  deselectedOtherSessions: 11,
  deselectedOtherSeries: 6,
  textOnlyDefaultSessions: 7,
  textOnlyDefaultSeries: 3,
  textOnlyOtherSessions: 8,
  textOnlyOtherSeries: 4,
  movedDefaultSessions: 9,
  movedDefaultSeries: 9,
  movedOtherSessions: 1234,
  movedOtherSeries: 100,
  people: 1,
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
  it('prints every group, each number shown as a count', () => {
    expect(countLines(COUNTS)).toEqual([
      'Upcoming sessions of Google-linked series that share less than their series.',
      '1. No Google entry of their own, at the import default: sessions 12, series 5',
      '2. No Google entry of their own, not at the import default: sessions under 5, series under 5',
      '3. Extra date or single instance, at the import default: sessions 0, series 0',
      '4. Extra date or single instance, not at the import default: sessions 6, series under 5',
      '5. Own Google entry, its calendar deselected at some time, at the import default: sessions 10, series under 5',
      '6. Own Google entry, its calendar deselected at some time, not at the import default: sessions 11, series 6',
      '7. Own Google entry at the original time, at the import default: sessions 7, series under 5',
      '8. Own Google entry at the original time, not at the import default: sessions 8, series under 5',
      '9. Own Google entry at another time, at the import default: sessions 9, series 9',
      '10. Own Google entry at another time, not at the import default: sessions 1234, series 100',
      '11. People with any of 1 to 10: under 5',
    ])
  })

  it('shows nothing else a row holds', () => {
    expect(countLines({ ...COUNTS, title: 'Evening walk' }).join('\n')).not.toContain('Evening')
  })

  it.each(['people', 'movedOtherSeries'])('refuses a row with %s missing', (key) => {
    expect(() => countLines({ ...COUNTS, [key]: undefined })).toThrow('not a count')
  })
})

describe('scripts/db/session-sharing-count.mjs without a database', () => {
  it.each([
    ['no connection string', {}],
    ['one that is not a URL', { DATABASE_URL: 'made-up-secret' }],
    // Never reached: the driver's endpoint for a loopback IP host is not a parseable URL.
    ['one it cannot reach', { DATABASE_URL: 'postgresql://u:made-up-secret@127.0.0.1:1/e2e' }],
  ])('prints one fixed line and fails with %s', (_, env) => {
    expect(run(env as Record<string, string>)).toEqual({ status: 1, out: '', err: FAILED })
  })
})

describe('.github/workflows/session-sharing-count.yml', () => {
  const read = (name: string): string =>
    fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8')
  const pins = (text: string): string[] =>
    [...text.matchAll(/uses: (.+)$/gm)].map((match) => match[1]!)
  const workflow = read('session-sharing-count.yml')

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

  it('gives the secret to its check and the count only, never to the whole job', () => {
    const steps = workflow.split(/^ {6}- /m)
    const holders = steps.filter((step) => step.includes('secrets.'))
    expect(holders.map((step) => step.split('\n')[0])).toEqual([
      'name: Require the MIGRATE_DATABASE_URL secret',
      'name: Count',
    ])
    for (const step of holders) {
      expect(step).toContain('DATABASE_URL: ${{ secrets.MIGRATE_DATABASE_URL }}')
    }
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
      'scripts/db/session-sharing-count.mjs',
    ])
  })
})
