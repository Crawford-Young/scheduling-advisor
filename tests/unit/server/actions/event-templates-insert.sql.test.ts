// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'

// saveEventAsTemplate's INSERT ... SELECT as the SQL that would reach Postgres
// (#764). event-templates.test.ts mocks drizzle and the schema, so it cannot
// see the builder's own rule: an insert-select must select every insertable
// column of the table, in table order, or drizzle throws before any SQL is
// sent. Here the real query builder runs on the pg-proxy driver, in the style
// of gear-insert.sql.test.ts; `respond` plays the database. A column added to
// `event_templates` without the select (or the reverse) fails this file.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  return { db }
})

import { getTableColumns } from 'drizzle-orm'
import { auth } from '@/auth'
import { eventTemplates } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { saveEventAsTemplate } from '@/server/actions/event-templates'

const USER = 'user-a'
const EVENT_ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const TEMPLATE_ID = '0d9a3e52-4c1b-4f7e-9a51-6f2b8c3d4e5f'
const START = '2026-12-10T10:00:00.000Z'
const END = '2026-12-10T10:45:00.000Z'

function theInsert(): Call {
  const inserts = proxy.calls.filter((call) => call.sql.startsWith('insert into'))
  expect(inserts).toHaveLength(1)
  return inserts[0]!
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = ({ sql }) =>
    sql.startsWith('insert into')
      ? [[TEMPLATE_ID, 'Morning run', 'Run', 45, false, null, [], []]]
      : [['Run', START, END, false, null, []]]
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})

it('sends one INSERT ... SELECT naming every event_templates column, in table order', async () => {
  const result = await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Morning run' })

  expect(logger.error).not.toHaveBeenCalled()
  expect(result).toMatchObject({ data: { id: TEMPLATE_ID, name: 'Morning run' } })
  const columns = Object.values(getTableColumns(eventTemplates)).map((column) => `"${column.name}"`)
  const [, listed] = /^insert into "event_templates" \((.*?)\) select /.exec(theInsert().sql)!
  expect(listed!.split(', ')).toEqual(columns)
})

it('selects one expression per column, in table order, each under its own name', async () => {
  await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Morning run' })

  const names = Object.values(getTableColumns(eventTemplates)).map((column) => column.name)
  const [, selected] = /\) select (.*?) from "users"/.exec(theInsert().sql)!
  // The owner column is the caller's users.id, which the builder prints bare.
  const aliases = selected!
    .split(', ')
    .map((expression) => (expression === '"id"' ? 'user_id' : /as "(\w+)"$/.exec(expression)![1]))
  expect(aliases).toEqual(names)
})

it('sends an all-day event as an all-day template, a whole day long (#368)', async () => {
  proxy.respond = ({ sql }) =>
    sql.startsWith('insert into')
      ? [[TEMPLATE_ID, 'Rest day', 'Rest', 1440, true, null, [], []]]
      : [['Rest', '2026-12-10T00:00:00.000Z', '2026-12-10T23:59:00.000Z', true, null, []]]

  const result = await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Rest day' })

  expect(result).toMatchObject({ data: { allDay: true, durationMinutes: 1440 } })
  const [, selected] = /\) select (.*?) from "users"/.exec(theInsert().sql)!
  const expressions = selected!.split(', ')
  const allDayAt = expressions.findIndex((expression) => expression.endsWith('as "all_day"'))
  const durationAt = expressions.findIndex((expression) =>
    expression.endsWith('as "duration_minutes"'),
  )
  expect(expressions[allDayAt]).toMatch(/^\$(\d+)::boolean as "all_day"$/)
  const param = (at: number) => Number(/^\$(\d+)/.exec(expressions[at]!)![1]) - 1
  expect(theInsert().params[param(allDayAt)]).toBe(true)
  expect(theInsert().params[param(durationAt)]).toBe(1440)
})
