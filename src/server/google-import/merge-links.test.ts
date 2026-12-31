import { beforeEach, describe, expect, it, vi } from 'vitest'

// The statements a merge and its Undo run on the import's links
// (cybond-specs#90): what each writes, and that every one binds the caller.
// What they do together is held on Postgres:
// tests/integration/series-merge-google.pg.test.ts.

const proxy = vi.hoisted(() => ({ rows: [] as unknown[][], params: [] as unknown[] }))
vi.mock('server-only', () => ({}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (_, params) => {
      proxy.params = params
      return { rows: proxy.rows }
    }),
  }
})

import type { SQL } from 'drizzle-orm'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { PgDialect } from 'drizzle-orm/pg-core'
import { MERGED_ETAG } from '@/lib/google-import'
import {
  backOnImport,
  followedSeries,
  keepLinks,
  linksMark,
  markTakenIn,
  standingSources,
  takeOffImport,
  unmarkTakenIn,
  withoutMergedParts,
} from '@/server/google-import/merge-links'

const USER = 'user-a'
const WALK = 'aaaaaaaa-0000-4000-8000-000000000001'
const SWIM = 'aaaaaaaa-0000-4000-8000-000000000002'
const MERGE = 'aaaaaaaa-0000-4000-8000-000000000003'

interface Statement {
  readonly sql: string
  readonly params: unknown[]
}
const sent = (item: unknown): Statement => (item as { toSQL: () => Statement }).toSQL()

beforeEach(() => {
  proxy.rows = []
})

describe('the links of a merged series', () => {
  it('are read as one mark over the caller’s own, each series asked for', () => {
    const { sql, params } = new PgDialect().sqlToQuery(linksMark(USER, [WALK, SWIM]) as SQL)
    expect(sql).toContain('md5(string_agg(')
    expect(params).toEqual(expect.arrayContaining([USER, WALK, SWIM]))
  })

  it('are kept in the merge’s record, those the sync follows or holds', () => {
    const { sql, params } = sent(keepLinks(USER, MERGE))
    expect(sql).toMatch(/^update "series_merges" set "sources"/)
    expect(sql).toContain("jsonb_build_object('links'")
    expect(params).toEqual(expect.arrayContaining([USER, MERGE, 'active', 'detached']))
    expect(params).not.toContain('suppressed')
  })

  it('are let go of, with the runs in flight called off', () => {
    const [began, links, runs] = takeOffImport(USER, MERGE).map(sent)
    expect(began!.sql).toMatch(/^update "events" set "moved_from_at" = link\.original_start_at/)
    expect(links!.sql).toMatch(/^update "google_event_links" set/)
    expect(links!.params).toEqual(expect.arrayContaining(['detached', MERGED_ETAG]))
    expect(runs!.sql).toMatch(/^update "google_import_calendars" set "sync_locked_until"/)
    for (const statement of [began, links, runs]) expect(statement!.params).toContain(USER)
  })

  it('come back as they were on Undo, and ask for a full list', () => {
    const [links, began, calendars] = backOnImport(USER, MERGE).map(sent)
    // Only one still held by the merge: one written since is left alone.
    expect(links!.sql).toContain('"google_event_links"."etag" = ')
    expect(links!.params).toContain(MERGED_ETAG)
    expect(began!.sql).toMatch(/^update "events" set "moved_from_at"/)
    expect(calendars!.sql).toContain('"sync_token" = ')
    for (const statement of [links, began, calendars]) expect(statement!.params).toContain(USER)
  })
})

describe('followedSeries', () => {
  it('names those of the caller’s series an active link writes', async () => {
    proxy.rows = [[WALK]]
    expect(await followedSeries(USER, [WALK, SWIM])).toEqual(new Set([WALK]))
    expect(proxy.params).toEqual([USER, 'series', 'active', WALK, SWIM])
  })
})

describe('withoutMergedParts', () => {
  const later = (id: string, fields: object = {}): GoogleEvent =>
    ({ id, iCalUID: `${id}@google.com`, ...fields }) as GoogleEvent
  const first = later('walk_R20990105T060000')
  const next = later('walk_R20990109T060000')

  it('reads nothing when no later part is listed', async () => {
    proxy.params = ['untouched']
    const items = [later('walk'), later('walk_20990105T060000Z', { recurringEventId: 'walk' })]
    expect(await withoutMergedParts(USER, items)).toBe(items)
    expect(proxy.params).toEqual(['untouched'])
  })

  it('reads no part from an iCalUID', async () => {
    proxy.params = ['untouched']
    const items = [later('class', { iCalUID: 'walk_R20990105T060000@google.com' })]
    expect(await withoutMergedParts(USER, items)).toBe(items)
    expect(proxy.params).toEqual(['untouched'])
  })

  it.each([
    ['merged', [['walk', MERGED_ETAG]], []],
    ['followed', [['walk', '"1"']], [first, next]],
    ['unknown', [], [first, next]],
    [
      'merged, with a followed part after it',
      [
        ['walk', MERGED_ETAG],
        ['walk_R20990105T060000', '"1"'],
      ],
      [first, next],
    ],
    [
      'followed, with a merged part after it',
      [
        ['walk_R20990107T060000', MERGED_ETAG],
        ['walk', '"1"'],
      ],
      [first],
    ],
  ])('goes by the part before it: %s', async (_, rows, left) => {
    proxy.rows = rows
    expect(await withoutMergedParts(USER, [first, next])).toEqual(left)
    expect(proxy.params).toContain(USER)
  })
})

describe('a merged series another merge takes in', () => {
  it.each([
    ['marks', markTakenIn],
    ['unmarks', unmarkTakenIn],
  ])("%s the caller's own records only", (_, statement) => {
    const { sql, params } = sent(statement(USER, MERGE))
    expect(sql).toContain('update "series_merges" set "sources"')
    expect(sql).toContain('takenInBy')
    expect(params.filter((param) => param === USER)).toHaveLength(2)
  })

  it("reads the caller's own series and records only", () => {
    const { params } = new PgDialect().sqlToQuery(
      standingSources(USER, new Date('2099-01-05T00:00:00Z')),
    )
    expect(params).toEqual([USER, USER, USER, '2099-01-05T00:00:00.000Z', USER])
  })
})
