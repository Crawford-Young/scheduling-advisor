import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Insert: db.insert(eventTemplates).select(build).returning(fields)
const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertSelect = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockInsertReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ select: mockInsertSelect }))
// Reads: db.select(fields).from(table).where(predicate)
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))
// Update: db.update(table).set(values).where(predicate).returning(fields)
const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockUpdateReturning }),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))
const mockDeleteWhere = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    insert: mockInsert,
    select: mockSelect,
    update: mockUpdate,
    delete: mockDelete,
  },
}))
vi.mock('@/db/schema', () => ({
  eventTemplates: {
    id: 'eventTemplates.id',
    userId: 'eventTemplates.userId',
    name: 'eventTemplates.name',
    title: 'eventTemplates.title',
    durationMinutes: 'eventTemplates.durationMinutes',
    allDay: 'eventTemplates.allDay',
    color: 'eventTemplates.color',
    details: 'eventTemplates.details',
    needs: 'eventTemplates.needs',
    updatedAt: 'eventTemplates.updatedAt',
  },
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    color: 'events.color',
    details: 'events.details',
  },
  users: { id: 'users.id' },
}))
vi.mock('drizzle-orm', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
    as: (alias: string) => ({ op: 'sql', text: strings.join('?'), values, alias }),
  })
  return {
    and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
    eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
    count: vi.fn(() => ({ op: 'count' })),
    sql,
  }
})

import { auth } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { eventTemplates, events, users } from '@/db/schema'
import {
  MAX_TEMPLATES,
  MAX_TEMPLATE_DURATION_MINUTES,
  MAX_TEMPLATE_TITLE_LENGTH,
  TEMPLATE_CAP_ERROR,
  TEMPLATE_DETAILS_ERROR,
  TEMPLATE_FULL_ERROR,
  TEMPLATE_NEEDS_CAP_ERROR,
} from '@/lib/event-templates'
import {
  createTemplate,
  deleteTemplate,
  editTemplate,
  renameTemplate,
  saveEventAsTemplate,
} from './event-templates'

const GEAR_NAME_REFUSAL =
  "Use letters, numbers, spaces and - ' & + . / ( ), starting with a letter or number"
const USER_ID = 'user-1'
const EVENT_ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const TEMPLATE_ID = '6c1d2f0e-7a55-4b57-9d63-0d3c2a6f1e22'
const NOTE = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }
const EXERCISE = { id: 'e1', kind: 'exercise', plan: { routes: [] }, shared: false }
const STORED_EVENT = {
  title: 'Gym',
  startAt: new Date('2026-12-10T10:00:00Z'),
  endAt: new Date('2026-12-10T11:30:00Z'),
  allDay: false,
  color: 'green',
  details: [NOTE, EXERCISE],
}
// The pages that read templates; /settings only links to /templates (#828).
const TEMPLATE_READERS = [['/calendar'], ['/events'], ['/templates']]

function expectTemplatesRevalidated(): void {
  expect(vi.mocked(revalidatePath).mock.calls).toEqual(TEMPLATE_READERS)
}

const SAVED = {
  id: TEMPLATE_ID,
  name: 'Leg day',
  title: 'Gym',
  durationMinutes: 90,
  allDay: false,
  color: 'green',
  details: [NOTE],
  needs: ['Bench'],
}

const TEMPLATE_INPUT = {
  name: ' Leg day ',
  title: ' Gym ',
  durationMinutes: 90,
  allDay: false,
  color: 'green',
  details: [NOTE, EXERCISE],
  needs: [' Yoga   mat ', 'Bench', 'yoga mat'],
}
const ACTIONS = [
  'saveEventAsTemplate',
  'renameTemplate',
  'deleteTemplate',
  'createTemplate',
  'editTemplate',
]

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

interface Recorded {
  readonly fields: Record<string, { readonly values?: readonly unknown[] }>
  readonly from: unknown
  readonly where: { readonly op: string; readonly args: readonly unknown[] }
}

/** Runs the builder handed to `insert().select()` against a recording query builder. */
function insertedSelect(): Recorded {
  const build = mockInsertSelect.mock.calls[0]?.[0] as (qb: unknown) => unknown
  const record: Record<string, unknown> = {}
  const qb = {
    select: (fields: Record<string, unknown>) => {
      record.fields = fields
      return {
        from: (table: unknown) => {
          record.from = table
          return {
            where: (predicate: unknown) => {
              record.where = predicate
              return 'built'
            },
          }
        },
      }
    },
  }
  expect(build(qb)).toBe('built')
  return record as unknown as Recorded
}

beforeEach(() => {
  vi.clearAllMocks()
  signIn()
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  mockSelectWhere.mockResolvedValue([STORED_EVENT])
  mockInsertReturning.mockResolvedValue([SAVED])
  mockUpdateReturning.mockResolvedValue([{ id: TEMPLATE_ID, name: 'Push day' }])
  mockDeleteWhere.mockResolvedValue(undefined)
})

describe('the module', () => {
  const source = readFileSync(join(__dirname, 'event-templates.ts'), 'utf8')

  it("is a 'use server' file whose only exports are async functions", () => {
    expect(source.startsWith("'use server'")).toBe(true)
    const exported = source.match(/^export\s+.*$/gm) ?? []
    expect(exported.length).toBe(ACTIONS.length)
    for (const line of exported) expect(line).toMatch(/^export async function /)
  })

  it('no export takes a user id: each takes one unknown input', () => {
    for (const name of ACTIONS) {
      expect(source).toMatch(new RegExp(`export async function ${name}\\(input: unknown\\)`))
    }
    expect(saveEventAsTemplate).toHaveLength(1)
    expect(renameTemplate).toHaveLength(1)
    expect(deleteTemplate).toHaveLength(1)
    expect(createTemplate).toHaveLength(1)
    expect(editTemplate).toHaveLength(1)
  })
})

describe.each([
  ['saveEventAsTemplate', () => saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })],
  ['renameTemplate', () => renameTemplate({ id: TEMPLATE_ID, name: 'Push day' })],
  ['deleteTemplate', () => deleteTemplate({ id: TEMPLATE_ID })],
  ['createTemplate', () => createTemplate(TEMPLATE_INPUT)],
  ['editTemplate', () => editTemplate({ id: TEMPLATE_ID, title: 'Squats' })],
])('%s refusals', (_name, call) => {
  it('refuses a signed-out caller before the limiter or any query', async () => {
    signIn(null)
    expect(await call()).toEqual({ error: 'Unauthorized', code: 'unauthorized' })
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('refuses when the limiter says limited', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await call()).toEqual({ error: 'Too many requests', code: 'rate_limited' })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('fails open when the limiter is unreachable', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('unavailable')
    expect(await call()).toHaveProperty('data')
    expect(checkRateLimit).toHaveBeenCalledWith(USER_ID)
  })
})

describe('saveEventAsTemplate', () => {
  it('re-reads the event by id AND the session user, selecting only the copied fields', async () => {
    await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })
    expect(mockSelect).toHaveBeenCalledWith({
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      color: events.color,
      details: events.details,
    })
    expect(mockSelectFrom).toHaveBeenCalledWith(events)
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: events.id, val: EVENT_ID },
        { op: 'eq', col: events.userId, val: USER_ID },
      ],
    })
  })

  it('inserts one row from the caller users row under the cap, with the copied fields', async () => {
    const result = await saveEventAsTemplate({ eventId: EVENT_ID, name: ' Leg day ' })
    expect(result).toEqual({ data: SAVED })
    expect(mockInsert).toHaveBeenCalledWith(eventTemplates)
    const built = insertedSelect()
    expect(built.from).toBe(users)
    expect(built.where.op).toBe('and')
    expect(built.where.args[0]).toEqual({ op: 'eq', col: users.id, val: USER_ID })
    expect(built.where.args[1]).toMatchObject({ text: '(?) < ?', values: [{}, MAX_TEMPLATES] })
    // The count subquery counts the caller's own templates.
    expect(mockSelectFrom).toHaveBeenCalledWith(eventTemplates)
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'eq',
      col: eventTemplates.userId,
      val: USER_ID,
    })
    // drizzle's insert ... select throws unless the selected keys are the table's
    // columns, all of them, in the order `eventTemplates` declares them (first
    // caught on Postgres by tests/e2e/signed-in/event-templates.spec.ts).
    expect(Object.keys(built.fields)).toEqual([
      'id',
      'userId',
      'name',
      'title',
      'durationMinutes',
      'allDay',
      'color',
      'details',
      'needs',
      'createdAt',
      'updatedAt',
    ])
    expect(built.fields.createdAt).toMatchObject({ text: 'now()', alias: 'created_at' })
    expect(built.fields.updatedAt).toMatchObject({ text: 'now()', alias: 'updated_at' })
    expect(built.fields.userId).toBe(users.id)
    expect(built.fields.name?.values).toEqual(['Leg day'])
    expect(built.fields.title?.values).toEqual(['Gym'])
    expect(built.fields.durationMinutes?.values).toEqual([90])
    expect(built.fields.allDay).toMatchObject({ values: [false], alias: 'all_day' })
    expect(built.fields.color?.values).toEqual(['green'])
    // The exercise block is dropped; only the note is kept.
    expect(built.fields.details?.values).toEqual([JSON.stringify([NOTE])])
    // An event says nothing about gear, so a template saved from one needs none.
    expect(built.fields.needs).toMatchObject({ values: ['[]'], alias: 'needs' })
    expectTemplatesRevalidated()
  })

  it('saves an all-day event as an all-day template, a whole day long (#368)', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        ...STORED_EVENT,
        startAt: new Date('2026-12-10T00:00:00Z'),
        endAt: new Date('2026-12-10T23:59:00Z'),
        allDay: true,
      },
    ])
    await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })
    const built = insertedSelect()
    expect(built.fields.allDay?.values).toEqual([true])
    expect(built.fields.durationMinutes?.values).toEqual([MAX_TEMPLATE_DURATION_MINUTES])
  })

  it('stores each block’s own Shared flag exactly as the event has it', async () => {
    const mixed = [
      { ...NOTE, id: 'a', shared: true },
      { ...NOTE, id: 'b', shared: false },
      { ...NOTE, id: 'c', shared: true },
    ]
    mockSelectWhere.mockResolvedValue([{ ...STORED_EVENT, details: mixed }])
    await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })
    expect(insertedSelect().fields.details?.values).toEqual([JSON.stringify(mixed)])
  })

  it('uses the template name when the event title is blank', async () => {
    mockSelectWhere.mockResolvedValue([{ ...STORED_EVENT, title: '   ' }])
    await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })
    expect(insertedSelect().fields.title?.values).toEqual(['Leg day'])
  })

  it('keeps a title over the cap cut to the cap, counted in code points', async () => {
    const over = '😀'.repeat(MAX_TEMPLATE_TITLE_LENGTH + 5)
    mockSelectWhere.mockResolvedValue([{ ...STORED_EVENT, title: over }])
    await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Leg day' })
    expect(insertedSelect().fields.title?.values).toEqual(['😀'.repeat(MAX_TEMPLATE_TITLE_LENGTH)])
  })

  it('refuses another person event, or a missing one, without a write', async () => {
    mockSelectWhere.mockResolvedValue([])
    expect(await saveEventAsTemplate({ eventId: EVENT_ID, name: 'x' })).toEqual({
      error: 'Event not found',
      code: 'not_found',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses an event whose details are not a valid list (a non-https link)', async () => {
    mockSelectWhere.mockResolvedValue([
      {
        ...STORED_EVENT,
        details: [{ id: 'l', kind: 'link', label: 'x', url: 'http://x.test', shared: false }],
      },
    ])
    const result = await saveEventAsTemplate({ eventId: EVENT_ID, name: 'x' })
    expect(result).toMatchObject({ code: 'invalid' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('reports the cap when the insert returns no row', async () => {
    mockInsertReturning.mockResolvedValue([])
    expect(await saveEventAsTemplate({ eventId: EVENT_ID, name: 'x' })).toEqual({
      error: TEMPLATE_CAP_ERROR,
      code: 'cap',
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses an input with an extra key such as a user id', async () => {
    const result = await saveEventAsTemplate({ eventId: EVENT_ID, name: 'x', userId: 'other' })
    expect(result).toMatchObject({ code: 'invalid' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('logs a thrown query without the name and says it failed', async () => {
    mockInsertReturning.mockRejectedValue(new Error('boom'))
    expect(await saveEventAsTemplate({ eventId: EVENT_ID, name: 'Secret' })).toEqual({
      error: 'Failed to save template',
      code: 'failed',
    })
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('Secret')
  })
})

describe('renameTemplate', () => {
  it('updates the name and updated_at of the caller own row only', async () => {
    expect(await renameTemplate({ id: TEMPLATE_ID, name: ' Push day ' })).toEqual({
      data: { id: TEMPLATE_ID, name: 'Push day' },
    })
    expect(mockUpdate).toHaveBeenCalledWith(eventTemplates)
    const set = mockUpdateSet.mock.calls[0]?.[0] as Record<string, unknown>
    expect(set.name).toBe('Push day')
    expect(set.updatedAt).toMatchObject({ op: 'sql', text: 'now()' })
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: eventTemplates.id, val: TEMPLATE_ID },
        { op: 'eq', col: eventTemplates.userId, val: USER_ID },
      ],
    })
    expectTemplatesRevalidated()
  })

  it('says not found when no row of the caller matches', async () => {
    mockUpdateReturning.mockResolvedValue([])
    expect(await renameTemplate({ id: TEMPLATE_ID, name: 'x' })).toEqual({
      error: 'Template not found',
      code: 'not_found',
    })
  })

  it('refuses an empty name', async () => {
    expect(await renameTemplate({ id: TEMPLATE_ID, name: ' ' })).toEqual({
      error: 'Enter a name',
      code: 'invalid',
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('says it failed when the query throws', async () => {
    mockUpdateReturning.mockRejectedValue(new Error('boom'))
    expect(await renameTemplate({ id: TEMPLATE_ID, name: 'x' })).toEqual({
      error: 'Failed to rename template',
      code: 'failed',
    })
  })
})

describe('deleteTemplate', () => {
  it('deletes by id AND the session user, a quiet success', async () => {
    expect(await deleteTemplate({ id: TEMPLATE_ID })).toEqual({ data: { id: TEMPLATE_ID } })
    expect(mockDelete).toHaveBeenCalledWith(eventTemplates)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: eventTemplates.id, val: TEMPLATE_ID },
        { op: 'eq', col: eventTemplates.userId, val: USER_ID },
      ],
    })
    expectTemplatesRevalidated()
  })

  it('refuses an id that is not a uuid', async () => {
    expect(await deleteTemplate({ id: 'nope' })).toMatchObject({ code: 'invalid' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('says it failed when the query throws', async () => {
    mockDeleteWhere.mockRejectedValue(new Error('boom'))
    expect(await deleteTemplate({ id: TEMPLATE_ID })).toEqual({
      error: 'Failed to delete template',
      code: 'failed',
    })
  })
})

describe('createTemplate', () => {
  it('inserts one row from the caller users row under the cap, with the parsed fields', async () => {
    expect(await createTemplate(TEMPLATE_INPUT)).toEqual({ data: SAVED })
    expect(mockInsert).toHaveBeenCalledWith(eventTemplates)
    const built = insertedSelect()
    // No event is read: the only select is the cap's count of the caller's own templates.
    expect(mockSelectFrom).toHaveBeenCalledTimes(1)
    expect(mockSelectFrom).toHaveBeenCalledWith(eventTemplates)
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'eq',
      col: eventTemplates.userId,
      val: USER_ID,
    })
    expect(built.from).toBe(users)
    expect(built.where.args[0]).toEqual({ op: 'eq', col: users.id, val: USER_ID })
    expect(built.where.args[1]).toMatchObject({ text: '(?) < ?', values: [{}, MAX_TEMPLATES] })
    expect(Object.keys(built.fields)).toEqual([
      'id',
      'userId',
      'name',
      'title',
      'durationMinutes',
      'allDay',
      'color',
      'details',
      'needs',
      'createdAt',
      'updatedAt',
    ])
    expect(built.fields.userId).toBe(users.id)
    expect(built.fields.name?.values).toEqual(['Leg day'])
    expect(built.fields.title?.values).toEqual(['Gym'])
    expect(built.fields.durationMinutes?.values).toEqual([90])
    expect(built.fields.allDay).toMatchObject({ values: [false], alias: 'all_day' })
    expect(built.fields.color?.values).toEqual(['green'])
    expect(built.fields.details?.values).toEqual([JSON.stringify([NOTE])])
    expect(built.fields.needs).toMatchObject({
      text: '?::jsonb',
      values: [JSON.stringify(['Yoga mat', 'Bench'])],
      alias: 'needs',
    })
    expectTemplatesRevalidated()
  })

  it('keeps the all-day flag it is given (#368)', async () => {
    await createTemplate({
      ...TEMPLATE_INPUT,
      allDay: true,
      durationMinutes: MAX_TEMPLATE_DURATION_MINUTES,
    })
    expect(insertedSelect().fields.allDay?.values).toEqual([true])
  })

  it('refuses an all-day template shorter than the whole day, without a write (#368)', async () => {
    const result = await createTemplate({ ...TEMPLATE_INPUT, allDay: true })
    expect(result).toMatchObject({ code: 'invalid' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('keeps a null colour', async () => {
    await createTemplate({ ...TEMPLATE_INPUT, color: null })
    expect(insertedSelect().fields.color?.values).toEqual([null])
  })

  it('reports the cap when the insert returns no row', async () => {
    mockInsertReturning.mockResolvedValue([])
    expect(await createTemplate(TEMPLATE_INPUT)).toEqual({ error: TEMPLATE_CAP_ERROR, code: 'cap' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses an input with an extra key such as a user id', async () => {
    const result = await createTemplate({ ...TEMPLATE_INPUT, userId: 'other' })
    expect(result).toMatchObject({ code: 'invalid' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses more needs than the cap with a readable error, without a write', async () => {
    const needs = Array.from({ length: 11 }, (_, index) => `Item ${index + 1}`)
    expect(await createTemplate({ ...TEMPLATE_INPUT, needs })).toEqual({
      error: TEMPLATE_NEEDS_CAP_ERROR,
      code: 'invalid',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses details that are not a valid list, without a write', async () => {
    const http = { id: 'l', kind: 'link', label: 'x', url: 'http://x.test', shared: false }
    expect(await createTemplate({ ...TEMPLATE_INPUT, details: [http] })).toEqual({
      error: TEMPLATE_DETAILS_ERROR,
      code: 'invalid',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('logs a thrown query without the name or title and says it failed', async () => {
    mockInsertReturning.mockRejectedValue(new Error('boom'))
    const input = { ...TEMPLATE_INPUT, name: 'Secret name', title: 'Secret title' }
    expect(await createTemplate(input)).toEqual({
      error: 'Failed to save template',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, 'createTemplate failed')
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toMatch(/Secret/)
  })
})

describe('editTemplate', () => {
  const OTHER = { id: 'n2', kind: 'note', text: 'Stretch', shared: true }
  const STORED = { ...SAVED, details: [NOTE, OTHER], needs: ['Bench'] }
  const UPDATED = { ...STORED, title: 'Squats' }
  const OWN = [
    { op: 'eq', col: eventTemplates.id, val: TEMPLATE_ID },
    { op: 'eq', col: eventTemplates.userId, val: USER_ID },
  ]

  /** The blocks as a form that opened on `opened` sends them. */
  function blocks(
    details: readonly (typeof NOTE)[],
    { opened = [NOTE, OTHER], edited = [] as string[], shared = [] as string[] } = {},
  ) {
    return {
      details,
      detailsSharedChanged: shared,
      detailsBase: { opened: opened.map(({ id }) => id), edited },
    }
  }

  function written(call = 0): Record<string, unknown> {
    return mockUpdateSet.mock.calls[call]?.[0] as Record<string, unknown>
  }

  beforeEach(() => {
    mockSelectWhere.mockResolvedValue([STORED])
    mockUpdateReturning.mockResolvedValue([UPDATED])
  })

  it('writes only the field it is given, on the caller own row, and answers the stored row', async () => {
    expect(await editTemplate({ id: TEMPLATE_ID, title: ' Squats ' })).toEqual({ data: UPDATED })

    expect(mockUpdate).toHaveBeenCalledWith(eventTemplates)
    expect(written()).toEqual({ title: 'Squats', updatedAt: expect.anything() })
    expect(written().updatedAt).toMatchObject({ op: 'sql', text: 'now()' })
    const [guard] = mockUpdateWhere.mock.calls[0] as [{ args: unknown[] }]
    expect(guard.args.filter(Boolean)).toEqual([{ op: 'and', args: OWN }])
    expectTemplatesRevalidated()
  })

  it('writes the length and All day together', async () => {
    const time = { allDay: true, durationMinutes: MAX_TEMPLATE_DURATION_MINUTES }
    await editTemplate({ id: TEMPLATE_ID, time })
    expect(written()).toEqual({ ...time, updatedAt: expect.anything() })
  })

  it("keeps a block's setting changed on another page when its text is edited here", async () => {
    const opened = [{ ...NOTE, shared: true }, OTHER]
    const typed = [{ ...NOTE, text: 'Bring two', shared: true }, OTHER]
    await editTemplate({ id: TEMPLATE_ID, details: blocks(typed, { opened, edited: ['n1'] }) })
    expect(written()).toEqual({
      details: [{ ...NOTE, text: 'Bring two' }, OTHER],
      updatedAt: expect.anything(),
    })
  })

  it('writes the gear over the names stored now', async () => {
    await editTemplate({ id: TEMPLATE_ID, needs: { added: ['Rope'], removed: [] } })
    expect(written()).toEqual({ needs: ['Bench', 'Rope'], updatedAt: expect.anything() })
  })

  it('works a list out again when it changed between the read and the write', async () => {
    const moved = { ...STORED, details: [NOTE, { ...OTHER, shared: false }] }
    mockSelectWhere.mockResolvedValueOnce([STORED]).mockResolvedValueOnce([moved])
    mockUpdateReturning.mockResolvedValueOnce([]).mockResolvedValueOnce([UPDATED])
    const typed = [{ ...NOTE, text: 'Bring two' }, OTHER]

    const result = await editTemplate({
      id: TEMPLATE_ID,
      details: blocks(typed, { edited: ['n1'] }),
    })

    expect(result).toEqual({ data: UPDATED })
    expect(written(0).details).toEqual(typed)
    expect(written(1).details).toEqual([typed[0], { ...OTHER, shared: false }])
    const [guard] = mockUpdateWhere.mock.calls[1] as [{ args: unknown[] }]
    expect(guard.args[1]).toMatchObject({
      values: [eventTemplates.details, JSON.stringify(moved.details)],
    })
  })

  it('gives up when the list keeps changing', async () => {
    mockUpdateReturning.mockResolvedValue([])
    const result = await editTemplate({ id: TEMPLATE_ID, needs: { added: ['Rope'], removed: [] } })
    expect(result).toEqual({ error: 'Failed to save template', code: 'failed' })
    expect(mockUpdate).toHaveBeenCalledTimes(3)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers the stored template, as the reads see it, when nothing was changed', async () => {
    mockSelectWhere.mockResolvedValue([{ ...STORED, details: 'x' }])
    expect(await editTemplate({ id: TEMPLATE_ID })).toEqual({ data: { ...STORED, details: [] } })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('merges over no blocks when the stored list does not read', async () => {
    mockSelectWhere.mockResolvedValue([{ ...STORED, details: 'x' }])
    await editTemplate({ id: TEMPLATE_ID, details: blocks([NOTE], { opened: [] }) })
    expect(written().details).toEqual([NOTE])
  })

  it.each([
    [
      'details',
      {
        details: blocks(
          Array.from({ length: 20 }, (_, index) => ({ ...NOTE, id: `mine-${index}` })),
          { opened: [] },
        ),
      },
    ],
    [
      'gear',
      {
        needs: {
          added: Array.from({ length: 10 }, (_, index) => `Item ${index + 1}`),
          removed: [],
        },
      },
    ],
  ])('says when the %s no longer fit beside those stored, without a write', async (_name, edit) => {
    expect(await editTemplate({ id: TEMPLATE_ID, ...edit })).toEqual({
      error: TEMPLATE_FULL_ERROR,
      code: 'invalid',
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('says not found when no row of the caller matches', async () => {
    mockSelectWhere.mockResolvedValue([])
    expect(await editTemplate({ id: TEMPLATE_ID, title: 'Squats' })).toEqual({
      error: 'Template not found',
      code: 'not_found',
    })
    expect(mockSelectWhere).toHaveBeenCalledWith({ op: 'and', args: OWN })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['an extra key such as a user id', { id: TEMPLATE_ID, title: 'Squats', userId: 'other' }],
    ['no id', { title: 'Squats' }],
    ['a whole template', { id: TEMPLATE_ID, ...TEMPLATE_INPUT }],
  ])('refuses %s, without a read or a write', async (_name, input) => {
    expect(await editTemplate(input)).toMatchObject({ code: 'invalid' })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a name that is not a gear name with a readable error', async () => {
    const needs = { added: ['<b>'], removed: [] }
    expect(await editTemplate({ id: TEMPLATE_ID, needs })).toEqual({
      error: GEAR_NAME_REFUSAL,
      code: 'invalid',
    })
  })

  it('logs a thrown query without the title and says it failed', async () => {
    mockUpdateReturning.mockRejectedValue(new Error('boom'))
    expect(await editTemplate({ id: TEMPLATE_ID, title: 'Secret title' })).toEqual({
      error: 'Failed to save template',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, 'editTemplate failed')
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toMatch(/Secret/)
  })
})
