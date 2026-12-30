// @vitest-environment node
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The statements the site blocking store sends (#841): each binds the caller.
// What Postgres makes of them is held by tests/integration/site-blocking.pg.test.ts.

interface Sent {
  readonly sql: string
  readonly params: readonly unknown[]
}
const mocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle((sql, params) => mocks.query({ sql, params }))
  const execute = db.execute.bind(db)
  // neon-http answers a raw statement as { rows }; pg-proxy hands back the rows alone.
  return {
    db: Object.assign(db, {
      execute: async (statement: SQL) => ({ rows: await execute(statement) }),
    }),
  }
})

import { MAX_SITE_RULES } from '@/lib/site-blocking'
import {
  changeSiteRule,
  deleteSiteRule,
  insertSiteRule,
  listSeriesTitles,
  listSiteRules,
  listTimedEvents,
} from './store'

const USER = 'user-1'
const ID = '3b0f1f0e-1d56-4c6e-9d4c-2f8f8f6f0a11'

function answer(...rows: readonly unknown[]): void {
  mocks.query.mockResolvedValueOnce({ rows })
}

function sent(call = 0): Sent {
  return mocks.query.mock.calls[call]![0] as Sent
}

beforeEach(() => {
  mocks.query.mockReset()
})

describe('listSiteRules', () => {
  it('reads the caller’s rules by domain, as the settings show them', async () => {
    answer([ID, 'example.com', ['Gym']])
    expect(await listSiteRules(USER)).toEqual([{ id: ID, domain: 'example.com', titles: ['Gym'] }])
    expect(sent().sql).toContain('where "site_block_rules"."user_id" = $1')
    expect(sent().sql).toContain('order by "site_block_rules"."domain"')
    expect(sent().params).toEqual([USER])
  })

  it('leaves out a stored row that is no rule, and keeps the rest', async () => {
    answer([ID, 'bad site', ['Gym']], [ID, 'example.com', ['Gym']], [ID, 'news.example', [7]])
    expect((await listSiteRules(USER)).map(({ domain }) => domain)).toEqual(['example.com'])
  })
})

describe('insertSiteRule', () => {
  it('inserts from the caller’s own row, under the cap, in one statement', async () => {
    answer({ id: ID })
    expect(await insertSiteRule(USER, 'example.com', ['Gym'])).toEqual({
      id: ID,
      domain: 'example.com',
      titles: ['Gym'],
    })
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sent().sql).toMatch(/^\s*insert into "site_block_rules"/)
    expect(sent().sql).toMatch(/on conflict .* do nothing/)
    expect(sent().params).toEqual(['example.com', '["Gym"]', USER, USER, MAX_SITE_RULES])
  })

  it('says duplicate when the caller has the domain already', async () => {
    answer()
    answer([ID])
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('duplicate')
    expect(sent(1).params).toEqual([USER, 'example.com'])
  })

  it('says cap when nothing else kept it out', async () => {
    answer()
    answer()
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('cap')
  })
})

describe('changeSiteRule', () => {
  it('changes the row that is both this one and the caller’s', async () => {
    answer([ID, 'example.com', []])
    expect(await changeSiteRule(USER, ID, 'example.com', [])).toEqual({
      id: ID,
      domain: 'example.com',
      titles: [],
    })
    expect(sent().sql).toMatch(/"id" = \$\d+ and .*"user_id" = \$\d+/)
    expect(sent().params).toEqual(expect.arrayContaining([ID, USER]))
  })

  it('says not_found when no row was the caller’s', async () => {
    answer()
    expect(await changeSiteRule(USER, ID, 'example.com', [])).toBe('not_found')
  })

  it('says duplicate when another rule of theirs has the domain', async () => {
    mocks.query.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '23505' }))
    expect(await changeSiteRule(USER, ID, 'example.com', [])).toBe('duplicate')
  })

  it('passes any other fault on', async () => {
    mocks.query.mockRejectedValueOnce(new Error('down'))
    await expect(changeSiteRule(USER, ID, 'example.com', [])).rejects.toThrow()
  })
})

describe('deleteSiteRule', () => {
  it('deletes only a row that is the caller’s', async () => {
    answer()
    await deleteSiteRule(USER, ID)
    expect(sent().sql).toMatch(/^delete from "site_block_rules".*"id" = \$1 and .*"user_id" = \$2/)
    expect(sent().params).toEqual([ID, USER])
  })
})

describe('listTimedEvents', () => {
  it('reads three columns of the caller’s timed events that meet the span', async () => {
    const from = new Date('2026-12-29T10:00:00.000Z')
    const to = new Date('2026-12-30T10:00:00.000Z')
    answer(['Gym', '2026-12-29 12:00:00+00', '2026-12-29 13:00:00+00'])
    expect(await listTimedEvents(USER, from, to)).toEqual([
      {
        title: 'Gym',
        startAt: new Date('2026-12-29T12:00:00.000Z'),
        endAt: new Date('2026-12-29T13:00:00.000Z'),
      },
    ])
    expect(sent().sql).toMatch(/^select "title", "start_at", "end_at" from "events" where/)
    expect(sent().params).toEqual([USER, false, from.toISOString(), to.toISOString()])
  })
})

describe('listSeriesTitles', () => {
  it('reads the titles of the caller’s own series, each once', async () => {
    answer(['Gym'], ['gym '], ['Yoga'])
    expect(await listSeriesTitles(USER)).toEqual(['Gym', 'Yoga'])
    expect(sent().sql).toContain('"event_series"."user_id" = $1')
    expect(sent().params[0]).toBe(USER)
  })
})
