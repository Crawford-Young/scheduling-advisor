// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { changesBlockShares, markedByHand, notSetByHand, setByHand } from './sharing-by-hand'

// Postgres proof: tests/integration/session-sharing-by-hand.pg.test.ts.

const text = (value: unknown): { sql: string; params: unknown[] } =>
  new PgDialect().sqlToQuery(value as SQL)

describe('setByHand', () => {
  it('takes the mark, and for a row without one whether anything changed it', () => {
    const asked =
      'coalesce("events"."sharing_by_hand", "events"."updated_at" is distinct from "events"."created_at")'

    expect(text(setByHand()).sql).toBe(asked)
    expect(text(notSetByHand()).sql).toBe(`not ${asked}`)
  })
})

describe('markedByHand', () => {
  it('marks a row where a part sent is not the one it has, and keeps its mark otherwise', () => {
    const { sharingByHand } = markedByHand({
      visibility: 'busy',
      locationVisible: true,
      descriptionVisible: false,
    })

    expect(text(sharingByHand)).toMatchObject({
      sql: 'case when ("events"."visibility" is distinct from $1 or "events"."location_visible" is distinct from $2 or "events"."description_visible" is distinct from $3) then true else "events"."sharing_by_hand" end',
      params: ['busy', true, false],
    })
  })

  it('asks of the parts sent alone', () => {
    expect(text(markedByHand({ locationVisible: false }).sharingByHand).sql).toBe(
      'case when ("events"."location_visible" is distinct from $1) then true else "events"."sharing_by_hand" end',
    )
  })

  it('marks every row where a block’s Shared changed, and none for a save without sharing', () => {
    expect(markedByHand({}, true)).toEqual({ sharingByHand: true })
    expect(markedByHand({})).toEqual({})
  })
})

describe('changesBlockShares', () => {
  const block = (id: string, shared: boolean) => ({ id, shared })

  it.each([
    ['a block switched', [block('a', true)], [block('a', false)], [], true],
    ['a block sent as it is', [block('a', true)], [block('a', true)], [], false],
    ['a new block', [block('a', true), block('b', true)], [block('a', true)], [], false],
    ['a block that keeps its own', [block('a', true)], [block('a', false)], ['a'], false],
    ['a block taken out', [], [block('a', false)], [], false],
  ])('%s', (_, sent, stored, keptIds, changes) => {
    expect(changesBlockShares(sent, stored, keptIds)).toBe(changes)
  })
})
