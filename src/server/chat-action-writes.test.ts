import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#52: confirming an update or delete on Cy's action card writes
// from the card. This plain module takes the session user's id from the
// 'use server' wrapper and never trusts the proposal: it reads the caller's own
// row again, refuses a fixed event, and refuses when the row is no longer the
// one Cy proposed against (its version differs). Only then does it write,
// through chat-event-writes (the fixed check in the statement's own WHERE).

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockLimit }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: { id: 'events.id', userId: 'events.userId', title: 'events.title' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn(),
  deleteChatEvent: vi.fn(),
  countChatConfirm: vi.fn(),
}))

import { countChatConfirm, deleteChatEvent, updateChatEvent } from '@/server/chat-event-writes'
import {
  appendDetails,
  confirmChatAction,
  eventVersion,
  readChatTarget,
} from '@/server/chat-action-writes'
import {
  MAX_COLOR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from '@/lib/schemas/event'

const EVENT_ID = '0b6f2a4e-1c3d-4e5f-8a7b-9c0d1e2f3a4b'
const ROW = {
  title: 'Pottery class',
  startAt: new Date('2031-05-07T17:00:00.000Z'),
  endAt: new Date('2031-05-07T18:00:00.000Z'),
  allDay: false,
  location: 'Studio 2',
  description: null,
  color: '#aa5500',
  status: 'pending',
  fixed: false,
  details: [{ id: 'n1', kind: 'note', text: 'Bring an apron', shared: false }],
}
const NOTE = { id: 'n2', kind: 'note', text: 'Bring clay', shared: false }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(countChatConfirm).mockResolvedValue(true)
  mockLimit.mockResolvedValue([ROW])
  vi.mocked(updateChatEvent).mockResolvedValue({ data: { id: EVENT_ID } } as never)
  vi.mocked(deleteChatEvent).mockResolvedValue({ data: { success: true } })
})

describe('eventVersion', () => {
  it('is a sha-256 hex digest, the same for the same event', () => {
    expect(eventVersion(ROW)).toMatch(/^[0-9a-f]{64}$/)
    expect(eventVersion({ ...ROW })).toBe(eventVersion(ROW))
  })

  it.each([
    ['title', { title: 'Pottery' }],
    ['start', { startAt: new Date('2031-05-07T17:30:00.000Z') }],
    ['end', { endAt: null }],
    ['all-day flag', { allDay: true }],
    ['location', { location: null }],
    ['description', { description: 'Wheel work' }],
    ['colour', { color: '#000000' }],
    ['status', { status: 'completed' }],
    ['details', { details: [] }],
  ])('changes when the %s changes', (_field, change) => {
    expect(eventVersion({ ...ROW, ...change })).not.toBe(eventVersion(ROW))
  })

  it('reads no undated start as a start', () => {
    const undated = { ...ROW, startAt: null, endAt: null }
    expect(eventVersion(undated)).toBe(eventVersion({ ...undated }))
    expect(eventVersion(undated)).not.toBe(eventVersion(ROW))
  })
})

describe('readChatTarget', () => {
  it("reads the caller's own row by id and user, one row at most", async () => {
    await expect(readChatTarget('u1', EVENT_ID)).resolves.toEqual(ROW)
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: 'u1' },
      ],
    })
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('answers undefined when the id is not one of the caller’s events', async () => {
    mockLimit.mockResolvedValue([])
    await expect(readChatTarget('u1', EVENT_ID)).resolves.toBeUndefined()
  })
})

describe('appendDetails', () => {
  it('appends after the stored list and re-validates the whole', () => {
    expect(appendDetails(ROW.details, [NOTE as never])).toEqual([ROW.details[0], NOTE])
    expect(appendDetails(null, [NOTE as never])).toEqual([NOTE])
  })

  it('refuses a stored list that no longer parses, and a merge that breaks the rules', () => {
    expect(appendDetails([{ kind: 'nope' }], [NOTE as never])).toEqual({
      error: "This event's stored details are invalid, so nothing can be added to them",
    })
    const duplicate = appendDetails(ROW.details, [{ ...NOTE, id: 'n1' } as never])
    expect(duplicate).toEqual({ error: expect.stringMatching(/^Invalid details: /) })
  })
})

describe('confirmChatAction', () => {
  const update = {
    entityId: EVENT_ID,
    operation: 'update',
    version: eventVersion(ROW),
    changes: { startAt: '2031-05-09T17:00:00.000Z', endAt: '2031-05-09T18:00:00.000Z' },
  }
  const remove = { entityId: EVENT_ID, operation: 'delete', version: eventVersion(ROW) }

  it('counts a confirm against the limiter once, before any read', async () => {
    await confirmChatAction('u1', remove)
    expect(countChatConfirm).toHaveBeenCalledTimes(1)
    expect(countChatConfirm).toHaveBeenCalledWith('u1')
    expect(vi.mocked(countChatConfirm).mock.invocationCallOrder[0]).toBeLessThan(
      mockSelect.mock.invocationCallOrder[0]!,
    )
  })

  it('reads and writes nothing when the limiter refuses the confirm', async () => {
    vi.mocked(countChatConfirm).mockResolvedValue(false)
    for (const input of [update, remove]) {
      await expect(confirmChatAction('u1', input)).resolves.toEqual({ refused: 'failed' })
    }
    expect(mockSelect).not.toHaveBeenCalled()
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it("updates the caller's event with the proposed changes when it is unchanged", async () => {
    await expect(confirmChatAction('u1', update)).resolves.toEqual({ done: true })
    expect(updateChatEvent).toHaveBeenCalledWith(
      'u1',
      { id: EVENT_ID, startAt: '2031-05-09T17:00:00.000Z', endAt: '2031-05-09T18:00:00.000Z' },
      'counted',
    )
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('deletes the event when the proposal was a delete', async () => {
    await expect(confirmChatAction('u1', remove)).resolves.toEqual({ done: true })
    expect(deleteChatEvent).toHaveBeenCalledWith('u1', EVENT_ID, 'counted')
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('appends proposed blocks to the stored list read at confirm time', async () => {
    const adding = { ...update, changes: { addDetails: [NOTE] } }
    await expect(confirmChatAction('u1', adding)).resolves.toEqual({ done: true })
    expect(updateChatEvent).toHaveBeenCalledWith(
      'u1',
      { id: EVENT_ID, details: [ROW.details[0], NOTE] },
      'counted',
    )
  })

  it('refuses blocks that would break the stored list, writing nothing', async () => {
    const clash = { ...update, changes: { addDetails: [{ ...NOTE, id: 'n1' }] } }
    // The card shows its own line for it; the validator's text never reaches it.
    await expect(confirmChatAction('u1', clash)).resolves.toEqual({ refused: 'failed' })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('reads the row as the caller: an event that is not theirs is not found', async () => {
    mockLimit.mockResolvedValue([])
    await expect(confirmChatAction('u2', update)).resolves.toEqual({ refused: 'missing' })
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: 'u2' },
      ],
    })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('refuses a fixed event, whatever the proposal says', async () => {
    mockLimit.mockResolvedValue([{ ...ROW, fixed: true }])
    for (const input of [update, remove]) {
      await expect(confirmChatAction('u1', input)).resolves.toEqual({ refused: 'fixed' })
    }
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('refuses when the event changed after Cy proposed, so the person asks again', async () => {
    mockLimit.mockResolvedValue([{ ...ROW, title: 'Pottery (moved)' }])
    for (const input of [update, remove]) {
      await expect(confirmChatAction('u1', input)).resolves.toEqual({ refused: 'changed' })
    }
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['no input', undefined],
    ['a non-object', 'delete it'],
    ['an id that is not a guid', { ...remove, entityId: 'abc' }],
    ['an unknown operation', { ...remove, operation: 'archive' }],
    ['a version that is no digest', { ...remove, version: 'v1' }],
    ['a delete that carries changes', { ...remove, changes: { title: 'x' } }],
    ['an update with no change', { ...update, changes: {} }],
    ['an update with no changes at all', { ...remove, operation: 'update' }],
    ['a change the card may not make', { ...update, changes: { fixed: false } }],
    ['an extra key', { ...remove, userId: 'u2' }],
    ['a block that is not a block', { ...update, changes: { addDetails: [{ kind: 'note' }] } }],
    ['an empty title', { ...update, changes: { title: '' } }],
    ['a title over its cap', { ...update, changes: { title: 'x'.repeat(MAX_TITLE_LENGTH + 1) } }],
    ['a colour over its cap', { ...update, changes: { color: 'x'.repeat(MAX_COLOR_LENGTH + 1) } }],
    [
      'a location over its cap',
      { ...update, changes: { location: 'x'.repeat(MAX_LOCATION_LENGTH + 1) } },
    ],
    [
      'a description over its cap',
      { ...update, changes: { description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) } },
    ],
  ])('refuses %s before any read', async (_label, input) => {
    await expect(confirmChatAction('u1', input)).resolves.toEqual({ refused: 'failed' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("answers a write's refusal as a code, never the write's own text", async () => {
    const refusals = [
      ['That event is fixed; you can change it yourself.', 'fixed'],
      ['That event marks one of your goals as done.', 'goal'],
      ['Not found', 'missing'],
      ['Too many requests', 'failed'],
      ['Database exploded at row 7', 'failed'],
      [{ fieldErrors: { endAt: ['endAt must be after startAt'] } }, 'failed'],
    ] as const
    for (const [error, refused] of refusals) {
      vi.mocked(updateChatEvent).mockResolvedValueOnce({ error } as never)
      await expect(confirmChatAction('u1', update)).resolves.toEqual({ refused })
      vi.mocked(deleteChatEvent).mockResolvedValueOnce({ error } as never)
      await expect(confirmChatAction('u1', remove)).resolves.toEqual({ refused })
    }
  })
})

describe('the module', () => {
  const source = readFileSync(join(__dirname, 'chat-action-writes.ts'), 'utf8')

  it('is plain: no directive, no session read; identity is the parameter', () => {
    expect(source).not.toMatch(/^\s*['"]use (server|client)['"]/m)
    expect(source).not.toMatch(/from '@\/auth'/)
    expect(source).not.toMatch(/\bawait auth\(/)
  })
})
