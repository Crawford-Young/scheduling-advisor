// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The mark a sharing edit leaves on a merge (cybond-specs#57), as the SQL that
// would reach Postgres. The merge's and Undo's own statements are held by
// src/server/core/series-merge.test.ts, the rows by
// tests/integration/series-merge.pg.test.ts. Invented fixtures only.

const calls = vi.hoisted(() => [] as { sql: string; params: unknown[] }[])

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params })
      return { rows: [] }
    }),
  }
})

import { hasSharingRecord, sharingSetMark } from '@/server/core/series-merge-sharing'

const USER = 'user-a'
const SERIES = 'aaaaaaaa-0000-4000-8000-000000000001'
const LEGACY = { seriesId: SERIES, untilBefore: null, updatedAtBefore: '2026-03-01T00:00:00.000Z' }

beforeEach(() => {
  vi.resetAllMocks()
  calls.length = 0
})

describe('sharingSetMark', () => {
  it('marks only the caller’s own standing merges into a series this transaction wrote', async () => {
    await (sharingSetMark(USER, SERIES) as unknown as PromiseLike<unknown>)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain(`'{"sharingSet": true}'::jsonb`)
    expect(calls[0]!.sql).toContain(
      'where ("series_merges"."user_id" = $1 and ("series_merges"."target_created" = $2 and "series_merges"."undone_at" is null and "series_merges"."target_series_id" in ($3) and exists (select "id" from "event_series" where ("event_series"."id" = $4 and "event_series"."user_id" = $5 and "event_series".xmin = pg_current_xact_id()::xid))))',
    )
    expect(calls[0]!.params).toEqual([USER, true, SERIES, SERIES, USER])
  })
})

describe('hasSharingRecord', () => {
  it('tells a merge that kept its events’ sharing, even of no event, from one that did not', () => {
    expect(hasSharingRecord([LEGACY, { ...LEGACY, sharingSet: true }])).toBe(false)
    expect(hasSharingRecord([LEGACY, { ...LEGACY, sharingBefore: [] }])).toBe(true)
  })
})
