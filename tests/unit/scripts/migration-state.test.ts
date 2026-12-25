import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { describe, expect, it } from 'vitest'
import {
  cleanErrorText,
  errorCause,
  errorSummary,
  isCommitSha,
  isInside,
  latestApplied,
  locateFailedStatement,
  migrationHash,
  orphanRows,
  parseJournal,
  partialApplyRange,
  pendingMigrations,
  rowsToEncryptLine,
  summaryMarkdown,
  unrecordedMigrations,
  validateAppliedRows,
} from '../../../scripts/db/migration-state.mjs'

const journal = [
  { idx: 0, when: 100, tag: '0000_first' },
  { idx: 1, when: 200, tag: '0001_second' },
  { idx: 2, when: 300, tag: '0002_third' },
]

describe('parseJournal', () => {
  it('returns the entries of a drizzle journal in file order', () => {
    const text = JSON.stringify({ version: '7', dialect: 'postgresql', entries: journal })
    expect(parseJournal(text)).toEqual(journal)
  })

  it('rejects invalid JSON without echoing any of it', () => {
    expect(() => parseJournal('{"entries": [::warning::leak')).toThrow(
      /^meta\/_journal\.json is not valid JSON$/,
    )
  })

  it('rejects a journal with no entries array', () => {
    expect(() => parseJournal('{"version":"7"}')).toThrow('meta/_journal.json has no entries')
  })

  it('rejects an entry without a numeric when or a string tag', () => {
    const bad = JSON.stringify({ entries: [{ idx: 0, when: '100', tag: '0000_first' }] })
    expect(() => parseJournal(bad)).toThrow('journal entry 0 needs a string tag and a numeric when')
    const noTag = JSON.stringify({ entries: [{ idx: 0, when: 100 }] })
    expect(() => parseJournal(noTag)).toThrow(
      'journal entry 0 needs a string tag and a numeric when',
    )
    const notObject = JSON.stringify({ entries: [null] })
    expect(() => parseJournal(notObject)).toThrow(
      'journal entry 0 needs a string tag and a numeric when',
    )
  })

  it('rejects a tag outside NNNN_lowercase_words by index, never echoing it', () => {
    for (const tag of [
      '../../etc/passwd',
      '0001_Upper',
      '001_short',
      '0001_x\n::warning::hi',
      '0001-',
    ]) {
      const text = JSON.stringify({ entries: [journal[0], { idx: 1, when: 200, tag }] })
      let message = ''
      try {
        parseJournal(text)
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toBe('journal entry 1 has an invalid tag (expected NNNN_lowercase_words)')
    }
  })

  it("accepts every tag in this repo's journal", () => {
    const text = fs.readFileSync('src/db/migrations/meta/_journal.json', 'utf8')
    expect(parseJournal(text).length).toBeGreaterThan(0)
  })
})

describe('isInside', () => {
  it('accepts a file directly or deeply inside the directory', () => {
    expect(isInside('/m', '/m/0000_a.sql')).toBe(true)
    expect(isInside('/m', '/m/meta/_journal.json')).toBe(true)
  })

  it('rejects the directory itself, a sibling with the same prefix, and an escape', () => {
    expect(isInside('/m', '/m')).toBe(false)
    expect(isInside('/m', '/m2/0000_a.sql')).toBe(false)
    expect(isInside('/m', '/m/../etc/passwd')).toBe(false)
  })
})

describe('isCommitSha', () => {
  it('accepts 40 lowercase hex only', () => {
    expect(isCommitSha('3d3c42e5aac5ba805825da76410c181273ba90b1')).toBe(true)
    expect(isCommitSha('3D3C42E5AAC5BA805825DA76410C181273BA90B1')).toBe(false)
    expect(isCommitSha('3d3c42e')).toBe(false)
    expect(isCommitSha('')).toBe(false)
    expect(isCommitSha(undefined)).toBe(false)
  })
})

describe('latestApplied', () => {
  it('is null when nothing is applied', () => {
    expect(latestApplied([])).toBeNull()
  })

  it('is the largest created_at, read as a number (bigint comes back as text)', () => {
    expect(latestApplied([{ created_at: '200' }, { created_at: 300 }, { created_at: '100' }])).toBe(
      300,
    )
  })

  it('is 0 when any row has a null created_at, as Postgres sorts NULL first under DESC', () => {
    expect(latestApplied([{ created_at: '300' }, { created_at: null }])).toBe(0)
  })
})

describe('pendingMigrations', () => {
  it('lists every entry when nothing is applied', () => {
    expect(pendingMigrations(journal, []).map((e) => e.tag)).toEqual([
      '0000_first',
      '0001_second',
      '0002_third',
    ])
  })

  it('lists nothing when the latest entry is applied', () => {
    const rows = [{ created_at: '100' }, { created_at: '200' }, { created_at: '300' }]
    expect(pendingMigrations(journal, rows)).toEqual([])
  })

  it('lists only the entries newer than the latest applied created_at', () => {
    const rows = [{ created_at: '100' }]
    expect(pendingMigrations(journal, rows).map((e) => e.tag)).toEqual([
      '0001_second',
      '0002_third',
    ])
  })

  it('compares by when, not by position, and keeps journal order (the order the migrator runs)', () => {
    // 0001 was generated with an older timestamp than 0000 — the real journal has this.
    const unsorted = [
      { idx: 0, when: 500, tag: '0000_first' },
      { idx: 1, when: 100, tag: '0001_backdated' },
      { idx: 2, when: 700, tag: '0002_third' },
      { idx: 3, when: 600, tag: '0003_fourth' },
    ]
    expect(pendingMigrations(unsorted, []).map((e) => e.tag)).toEqual([
      '0000_first',
      '0001_backdated',
      '0002_third',
      '0003_fourth',
    ])
    // Applied through 0000: the backdated 0001 is skipped by the migrator, so it is not pending.
    expect(pendingMigrations(unsorted, [{ created_at: '500' }]).map((e) => e.tag)).toEqual([
      '0002_third',
      '0003_fourth',
    ])
  })

  it('treats a null created_at row like the migrator does: everything is pending', () => {
    expect(pendingMigrations(journal, [{ created_at: '300' }, { created_at: null }])).toHaveLength(
      3,
    )
  })
})

describe('migrationHash', () => {
  it('is the sha256 hex of the text', () => {
    expect(migrationHash('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(migrationHash('CREATE TABLE "é";')).toBe(
      createHash('sha256').update('CREATE TABLE "é";', 'utf8').digest('hex'),
    )
  })

  it("matches drizzle's readMigrationFiles hash for every migration in this repo", () => {
    const migrationsFolder = path.resolve('src/db/migrations')
    const drizzleHashes = readMigrationFiles({ migrationsFolder }).map((m) => m.hash)
    const entries = parseJournal(
      fs.readFileSync(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    )
    const ours = entries.map((entry) =>
      migrationHash(fs.readFileSync(path.join(migrationsFolder, `${entry.tag}.sql`)).toString()),
    )
    expect(ours).toEqual(drizzleHashes)
  })
})

describe('unrecordedMigrations', () => {
  const hashed = journal.map((entry) => ({ ...entry, hash: `h-${entry.tag}` }))
  const row = (tag: string, createdAt: number) => ({
    hash: `h-${tag}`,
    created_at: String(createdAt),
  })

  it('lists nothing when nothing is applied (everything is pending instead)', () => {
    expect(unrecordedMigrations(hashed, [])).toEqual([])
  })

  it('lists nothing when every entry up to the newest row is recorded', () => {
    const rows = [row('0000_first', 100), row('0001_second', 200), row('0002_third', 300)]
    expect(unrecordedMigrations(hashed, rows)).toEqual([])
  })

  it('lists an older entry whose hash is absent: the migrator will skip it', () => {
    const rows = [row('0000_first', 100), row('0002_third', 300)]
    expect(unrecordedMigrations(hashed, rows).map((e) => e.tag)).toEqual(['0001_second'])
  })

  it('lists an entry whose file changed after it was applied (its hash no longer matches)', () => {
    const rows = [row('0000_first', 100), row('0001_second', 200)]
    const edited = hashed.map((e) => (e.tag === '0000_first' ? { ...e, hash: 'h-edited' } : e))
    expect(unrecordedMigrations(edited, rows).map((e) => e.tag)).toEqual(['0000_first'])
  })

  it('leaves entries newer than the newest row to the pending list', () => {
    expect(unrecordedMigrations(hashed, [row('0000_first', 100)])).toEqual([])
  })

  it('counts a backdated entry as recorded when its hash is in the table', () => {
    const backdated = [
      { idx: 0, when: 500, tag: '0000_first', hash: 'h-0000_first' },
      { idx: 1, when: 100, tag: '0001_backdated', hash: 'h-0001_backdated' },
    ]
    const rows = [row('0000_first', 500), row('0001_backdated', 100)]
    expect(unrecordedMigrations(backdated, rows)).toEqual([])
    expect(unrecordedMigrations(backdated, [row('0000_first', 500)]).map((e) => e.tag)).toEqual([
      '0001_backdated',
    ])
  })

  it('lists the newest recorded entry when its file was edited (the <= boundary)', () => {
    const rows = [row('0000_first', 100), row('0001_second', 200)]
    const edited = hashed
      .slice(0, 2)
      .map((e) => (e.tag === '0001_second' ? { ...e, hash: 'h-edited' } : e))
    expect(unrecordedMigrations(edited, rows).map((e) => e.tag)).toEqual(['0001_second'])
  })

  it('lists nothing when a null created_at makes the migrator re-run everything', () => {
    expect(unrecordedMigrations(hashed, [{ hash: 'x', created_at: null }])).toEqual([])
  })
})

describe('orphanRows', () => {
  const hashed = journal.map((entry) => ({ ...entry, hash: `h-${entry.tag}` }))

  it('lists rows whose hash matches no journal entry, in table order', () => {
    const rows = [
      { hash: 'h-0000_first', created_at: '100' },
      { hash: 'h-other-branch', created_at: '250' },
      { hash: 'h-0001_second', created_at: '200' },
    ]
    expect(orphanRows(hashed, rows)).toEqual([{ hash: 'h-other-branch', created_at: '250' }])
  })

  it('lists nothing when every row is in the journal, or there are no rows', () => {
    expect(orphanRows(hashed, [{ hash: 'h-0002_third', created_at: '300' }])).toEqual([])
    expect(orphanRows(hashed, [])).toEqual([])
  })
})

describe('locateFailedStatement', () => {
  const migrations = [
    {
      tag: '0001_a',
      text: 'CREATE TABLE a (x int);\n--> statement-breakpoint\nALTER TABLE a ADD y int;',
    },
    { tag: '0002_b', text: 'ALTER TABLE a ADD z int;' },
  ]

  it('names the migration and 1-based statement whose text failed', () => {
    expect(locateFailedStatement(migrations, 'ALTER TABLE a ADD y int;')).toEqual({
      tag: '0001_a',
      statement: 2,
      total: 2,
    })
    expect(locateFailedStatement(migrations, '\nALTER TABLE a ADD z int;\n')).toEqual({
      tag: '0002_b',
      statement: 1,
      total: 1,
    })
  })

  it('is null when the query is not a migration statement or is missing', () => {
    expect(locateFailedStatement(migrations, 'insert into drizzle.__drizzle_migrations')).toBeNull()
    expect(locateFailedStatement(migrations, undefined)).toBeNull()
  })
})

describe('partialApplyRange', () => {
  const pending = ['0001_a', '0002_b', '0003_c']

  it('runs from the first pending entry with no row through the one that failed', () => {
    expect(partialApplyRange(pending, pending, '0002_b')).toEqual({
      firstUnrecorded: '0001_a',
      mayHaveLanded: ['0001_a', '0002_b'],
    })
  })

  it('runs to the end when the failing migration is unknown', () => {
    expect(partialApplyRange(pending, ['0002_b', '0003_c'], null)).toEqual({
      firstUnrecorded: '0002_b',
      mayHaveLanded: ['0002_b', '0003_c'],
    })
  })

  it('is empty when every pending entry has a row', () => {
    expect(partialApplyRange(pending, [], null)).toEqual({
      firstUnrecorded: null,
      mayHaveLanded: [],
    })
  })
})

describe('cleanErrorText', () => {
  const url = 'postgresql://u:s3cret@db.example/app'

  it('scrubs the connection string and makes the text one safe line', () => {
    const raw = `connect to ${url} failed\n::error::injected \`code\`\u202e\u0007  done`
    expect(cleanErrorText(raw, url)).toBe(
      "connect to [DATABASE_URL] failed ::error::injected 'code' done",
    )
  })

  it('caps the length', () => {
    const out = cleanErrorText('x'.repeat(2000), '')
    expect(out).toHaveLength(501)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('errorCause', () => {
  const url = 'postgresql://u:s3cret@db.example/app'

  it("reports a failed query's Postgres error and code, never the query text", () => {
    const failure = Object.assign(new Error('Failed query: ALTER TABLE secret_sql\nparams: '), {
      query: 'ALTER TABLE secret_sql',
      cause: Object.assign(new Error('column "fixed" of relation "events" already exists'), {
        code: '42701',
      }),
    })
    expect(errorCause(failure, url)).toBe(
      'column "fixed" of relation "events" already exists (SQLSTATE 42701)',
    )
  })

  it('says so when a failed query carries no cause', () => {
    const failure = Object.assign(new Error('Failed query: SELECT 1'), { query: 'SELECT 1' })
    expect(errorCause(failure, url)).toBe('the database returned no error detail')
  })

  it('reports a cause without a code, and any other error by its scrubbed message', () => {
    const failure = Object.assign(new Error('Failed query: x'), {
      query: 'x',
      cause: new Error(`fetch failed for ${url}`),
    })
    expect(errorCause(failure, url)).toBe('fetch failed for [DATABASE_URL]')
    expect(errorCause(new Error('network down'), url)).toBe('network down')
    expect(errorCause('plain string', url)).toBe('plain string')
  })
})

describe('errorSummary', () => {
  it('reports a run that stopped before the database was read', () => {
    expect(errorSummary('journal entry 3 has an invalid tag (expected NNNN_lowercase_words)')).toBe(
      '## Migrations: FAILED before anything ran\n\njournal entry 3 has an invalid tag (expected NNNN_lowercase_words)\n',
    )
  })
})

describe('errorSummary after an apply started', () => {
  it('does not claim nothing ran', () => {
    const md = errorSummary('connection reset', { afterApply: true })
    expect(md).not.toContain('before anything ran')
    expect(md).toContain('## Migrations: FAILED after the apply started')
    expect(md).toContain('state unknown')
    expect(md).toContain('connection reset')
  })
})

describe('validateAppliedRows', () => {
  const hash = 'a'.repeat(64)

  it('returns well-formed rows untouched, including a null created_at', () => {
    const rows = [
      { hash, created_at: '1700000000000' },
      { hash, created_at: 5 },
      { hash, created_at: null },
    ]
    expect(validateAppliedRows(rows)).toBe(rows)
  })

  it.each([
    ['a hash with a fake summary line', { hash: `${hash}\n::error::x`, created_at: '1' }],
    ['a short hash', { hash: 'abc', created_at: '1' }],
    ['a non-string hash', { hash: 7, created_at: '1' }],
    ['a null hash', { hash: null, created_at: '1' }],
    ['a created_at with text', { hash, created_at: '1\n- fake' }],
    ['a negative created_at', { hash, created_at: '-1' }],
    ['a fractional created_at', { hash, created_at: 1.5 }],
    ['an object created_at', { hash, created_at: {} }],
  ])('rejects %s without echoing it', (_label, row) => {
    expect(() => validateAppliedRows([{ hash, created_at: '1' }, row as never])).toThrow(
      /^migrations table row 1 has a malformed hash or created_at$/,
    )
  })
})

describe('summaryMarkdown', () => {
  const base = { journalCount: 3, appliedCount: 3, pending: [] as string[] }

  it('shows the target commit when one is given', () => {
    const sha = '3d3c42e5aac5ba805825da76410c181273ba90b1'
    expect(summaryMarkdown({ ...base, apply: false, targetSha: sha })).toContain(
      `Target commit: \`${sha}\``,
    )
    expect(summaryMarkdown({ ...base, apply: false })).not.toContain('Target commit')
  })

  it('lists rows not in this journal as information', () => {
    const md = summaryMarkdown({
      ...base,
      apply: false,
      orphans: [{ hash: 'abc', created_at: '250' }],
    })
    expect(md).toContain('Recorded but not in this journal (1):\n\n- hash `abc` (created_at 250)')
    expect(summaryMarkdown({ ...base, apply: false })).toContain(
      'Recorded but not in this journal (0): none',
    )
  })

  it('says a refused apply ran nothing', () => {
    const md = summaryMarkdown({
      ...base,
      apply: true,
      refused: true,
      unrecorded: [{ tag: '0001_second', when: 200, hash: 'abc' }],
    })
    expect(md).toContain('**Apply refused: nothing ran.**')
    expect(md.indexOf('Apply refused')).toBeLessThan(md.indexOf('Not recorded as applied'))
    expect(md).not.toContain('Applied now')
  })

  it('gives the missing-file reason, not "not recorded", when .sql files are missing', () => {
    const md = summaryMarkdown({
      ...base,
      apply: true,
      refused: true,
      missing: ['0003_gone'],
    })
    expect(md).toContain('**Apply refused: nothing ran.**')
    expect(md).toContain('journal names .sql files that do not exist')
    expect(md).not.toContain('listed as not recorded')
  })

  it('reports a failed apply: where, what may have landed, and the cause', () => {
    const md = summaryMarkdown({
      ...base,
      apply: true,
      pending: ['0001_a', '0002_b'],
      appliedNow: [],
      stillPending: ['0001_a', '0002_b'],
      failure: {
        failedAt: { tag: '0002_b', statement: 2, total: 3 },
        firstUnrecorded: '0001_a',
        mayHaveLanded: [
          { tag: '0001_a', when: 100, hash: 'h1' },
          { tag: '0002_b', when: 200, hash: 'h2' },
        ],
        cause: 'column "x" already exists (SQLSTATE 42701)',
      },
    })
    expect(md).toContain('**Apply FAILED** in `0002_b`, statement 2 of 3.')
    expect(md).toContain('First pending migration with no row: `0001_a`.')
    expect(md).toContain(
      'Statements of these may already have landed with no row recorded (neon-http has no transactions). Each row to insert once its migration is complete:\n\n- `0001_a` (when 100, hash `h1`)\n- `0002_b` (when 200, hash `h2`)',
    )
    expect(md).toContain('Cause:\n\n```text\ncolumn "x" already exists (SQLSTATE 42701)\n```')
    expect(md.indexOf('Apply FAILED')).toBeLessThan(md.indexOf('Pending ('))
  })

  it('reports a failed apply whose failing statement is unknown', () => {
    const md = summaryMarkdown({
      ...base,
      apply: true,
      appliedNow: [],
      stillPending: [],
      failure: { failedAt: null, firstUnrecorded: null, mayHaveLanded: [], cause: 'network down' },
    })
    expect(md).toContain('**Apply FAILED** (failing statement not identified).')
    expect(md).toContain('First pending migration with no row: none.')
    expect(md).not.toContain('may already have landed')
  })

  it('puts unrecorded entries and missing files first, with what to record', () => {
    const md = summaryMarkdown({
      apply: false,
      journalCount: 3,
      appliedCount: 2,
      pending: [],
      unrecorded: [{ tag: '0001_second', when: 200, hash: 'abc' }],
      missing: ['0002_third'],
    })
    expect(md.indexOf('Not recorded as applied')).toBeLessThan(md.indexOf('Pending (0)'))
    expect(md).toContain(
      '**Not recorded as applied (the migrator will skip these) (1):**\n\n- `0001_second` (when 200, hash `abc`)',
    )
    expect(md).toContain('**Missing .sql files (1):**\n\n- `0002_third.sql`')
  })

  it('reports a clean hash check', () => {
    const md = summaryMarkdown({ apply: false, journalCount: 3, appliedCount: 3, pending: [] })
    expect(md).toContain('Not recorded as applied (the migrator will skip these) (0): none')
    expect(md).not.toContain('Missing .sql files')
  })

  it('reports a dry run with its pending list', () => {
    const md = summaryMarkdown({
      apply: false,
      journalCount: 3,
      appliedCount: 1,
      pending: ['0001_second', '0002_third'],
    })
    expect(md).toContain('## Migrations: dry run')
    expect(md).toContain('Journal entries: 3 · rows in drizzle.__drizzle_migrations: 1')
    expect(md).toContain('Pending (2):')
    expect(md).toContain('- `0001_second`\n- `0002_third`')
    expect(md).not.toContain('Applied now')
  })

  it.each([
    [0, 'Rows for scripts/encrypt-account-tokens.mjs to update: 0'],
    [null, 'Rows for scripts/encrypt-account-tokens.mjs to update: unknown'],
  ])('reports the rows still to encrypt when it was asked for them: %s', (count, line) => {
    expect(rowsToEncryptLine(count)).toBe(line)
    expect(summaryMarkdown({ ...base, apply: false, rowsToEncrypt: count })).toContain(line)
    expect(summaryMarkdown({ ...base, apply: false })).not.toContain('to update')
  })

  it('says so when nothing is pending', () => {
    const md = summaryMarkdown({ apply: false, journalCount: 3, appliedCount: 3, pending: [] })
    expect(md).toContain('Pending (0): none')
  })

  it('reports an apply with what landed and what is still pending', () => {
    const md = summaryMarkdown({
      apply: true,
      journalCount: 3,
      appliedCount: 3,
      pending: ['0002_third'],
      appliedNow: ['0001_second'],
      stillPending: ['0002_third'],
    })
    expect(md).toContain('## Migrations: apply')
    expect(md).toContain('Applied now (1):\n\n- `0001_second`')
    expect(md).toContain('Still pending (1):\n\n- `0002_third`')
  })

  it('reports an apply with none applied and none left', () => {
    const md = summaryMarkdown({
      apply: true,
      journalCount: 3,
      appliedCount: 3,
      pending: [],
      appliedNow: [],
      stillPending: [],
    })
    expect(md).toContain('Applied now (0): none')
    expect(md).toContain('Still pending (0): none')
  })
})
