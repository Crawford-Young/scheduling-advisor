// @vitest-environment node
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The statements the site blocking store sends (#841): each binds the caller.
// What Postgres makes of them is held by tests/integration/site-blocking.pg.test.ts.

interface Sent {
  readonly sql: string
  readonly params: readonly unknown[]
}
const mocks = vi.hoisted(() => ({ query: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: mocks.logError } }))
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

import { MAX_RULE_TITLES, MAX_SITE_RULES } from '@/lib/site-blocking'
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
  mocks.logError.mockReset()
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
    answer(['news.example'], ['example.com'])
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('duplicate')
    expect(sent(1).params).toEqual([USER])
  })

  it('says nothing was written when the look for a duplicate fails', async () => {
    answer()
    mocks.query.mockRejectedValueOnce(new Error('down'))
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('unsaved')
    expect(mocks.logError).toHaveBeenCalledOnce()
  })

  it('passes a failed insert on, since it may have been written', async () => {
    mocks.query.mockRejectedValueOnce(new Error('down'))
    await expect(insertSiteRule(USER, 'example.com', [])).rejects.toThrow()
  })

  it('says cap when the caller has that many', async () => {
    answer()
    answer(...Array.from({ length: MAX_SITE_RULES }, (_, index) => [`site-${index}.example`]))
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('cap')
  })

  it('says nothing was written when what kept it out has gone since', async () => {
    answer()
    answer(['news.example'])
    expect(await insertSiteRule(USER, 'example.com', [])).toBe('unsaved')
    expect(mocks.logError).not.toHaveBeenCalled()
  })
})

describe('changeSiteRule', () => {
  const ADD_WALK = { titles: { added: ['Walk'], removed: [] } }

  it('reads and changes the row that is both this one and the caller’s', async () => {
    answer([ID, 'example.com', ['Gym']])
    answer([ID, 'other.example', ['Gym']])
    expect(await changeSiteRule(USER, ID, { site: 'other.example' })).toEqual({
      id: ID,
      domain: 'other.example',
      titles: ['Gym'],
    })
    for (const call of [0, 1]) {
      expect(sent(call).sql).toMatch(/"id" = \$\d+ and .*"user_id" = \$\d+/)
      expect(sent(call).params).toEqual(expect.arrayContaining([ID, USER]))
    }
    expect(sent(1).sql).not.toContain('"unblock_titles" =')
  })

  it('merges the titles over those stored, and writes them only while those stand', async () => {
    answer([ID, 'example.com', ['Gym']])
    answer([ID, 'example.com', ['Gym', 'Walk']])
    await changeSiteRule(USER, ID, ADD_WALK)
    expect(sent(1).sql).not.toContain('"domain" =')
    expect(sent(1).sql).toMatch(/where .*"unblock_titles" is not distinct from \$\d+::jsonb/)
    expect(sent(1).params).toEqual(expect.arrayContaining(['["Gym","Walk"]', '["Gym"]']))
  })

  it('works the titles out again when they changed under it', async () => {
    answer([ID, 'example.com', ['Gym']])
    answer()
    answer([ID, 'example.com', ['Study']])
    answer([ID, 'example.com', ['Study', 'Walk']])
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toMatchObject({ titles: ['Study', 'Walk'] })
    expect(sent(3).params).toContain('["Study","Walk"]')
  })

  it('gives up when they keep changing', async () => {
    for (let call = 0; call < 6; call++)
      answer(...(call % 2 === 0 ? [[ID, 'example.com', []]] : []))
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toBe('unsaved')
    expect(mocks.logError).toHaveBeenCalledOnce()
  })

  it.each([
    ['the first read', 0],
    ['a read after a write that matched nothing', 1],
  ])('says nothing was written when %s fails', async (_name, tries) => {
    if (tries === 1) {
      answer([ID, 'example.com', ['Gym']])
      answer()
    }
    mocks.query.mockRejectedValueOnce(new Error('down'))
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toBe('unsaved')
    expect(mocks.logError).toHaveBeenCalledOnce()
  })

  it('answers what is stored, writing nothing, when nothing was changed', async () => {
    answer([ID, 'example.com', ['Gym']])
    expect(await changeSiteRule(USER, ID, {})).toMatchObject({ titles: ['Gym'] })
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it('says full when the titles no longer fit', async () => {
    answer([ID, 'example.com', Array.from({ length: MAX_RULE_TITLES }, (_, i) => `Event ${i}`)])
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toBe('full')
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it('says not_found when no row was the caller’s, or it is no rule', async () => {
    answer()
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toBe('not_found')
    answer([ID, 'example.com', [7]])
    expect(await changeSiteRule(USER, ID, ADD_WALK)).toBe('not_found')
  })

  it('says duplicate when another rule of theirs has the domain, and passes other faults on', async () => {
    answer([ID, 'example.com', []])
    mocks.query.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '23505' }))
    expect(await changeSiteRule(USER, ID, { site: 'other.example' })).toBe('duplicate')
    answer([ID, 'example.com', []])
    mocks.query.mockRejectedValueOnce(new Error('down'))
    await expect(changeSiteRule(USER, ID, { site: 'other.example' })).rejects.toThrow()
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
