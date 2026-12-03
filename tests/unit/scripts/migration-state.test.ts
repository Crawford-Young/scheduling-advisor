import { describe, expect, it } from 'vitest'
import {
  latestApplied,
  parseJournal,
  pendingMigrations,
  summaryMarkdown,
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

describe('summaryMarkdown', () => {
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
