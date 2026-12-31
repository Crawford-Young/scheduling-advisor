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
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn(), reportError: vi.fn() }))
vi.mock('@/server/chat-event-writes', () => ({
  CHAT_FIXED_REFUSAL: 'That event is fixed; you can change it yourself.',
  CHAT_GOAL_DONE_REFUSAL: 'That event marks one of your goals as done.',
  updateChatEvent: vi.fn(),
  deleteChatEvent: vi.fn(),
  countChatConfirm: vi.fn(),
}))
vi.mock('@/server/sharing-defaults', () => ({ getSharingDefaults: vi.fn() }))

import { countChatConfirm, deleteChatEvent, updateChatEvent } from '@/server/chat-event-writes'
import { getSharingDefaults } from '@/server/sharing-defaults'
import { reportError } from '@/lib/report-error'
import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import {
  appendDetails,
  confirmChatAction,
  confirmChatActions,
  eventVersion,
  readChatTarget,
  readChatTargets,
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
  settingNow(false)
})

/** The account's detail setting as it is stored when the card is confirmed. */
function settingNow(shareDetails: boolean): void {
  vi.mocked(getSharingDefaults).mockResolvedValue({ visibility: 'friends', shareDetails })
}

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

// cybond-specs#60: proposeChanges reads every event it names in one read.
describe('readChatTargets', () => {
  const OTHER_ID = '1c7a3b5f-2d4e-4f60-9b8c-0d1e2f3a4b5c'

  it("reads the caller's own rows by id and user in one read, keyed by id", async () => {
    mockWhere.mockResolvedValueOnce([
      { id: EVENT_ID, ...ROW },
      { id: OTHER_ID, ...ROW, title: 'Glaze firing' },
    ])
    const rows = await readChatTargets('u1', [EVENT_ID, OTHER_ID])
    expect(mockWhere).toHaveBeenCalledExactlyOnceWith({
      op: 'and',
      args: [
        { op: 'inArray', col: 'events.id', val: [EVENT_ID, OTHER_ID] },
        { op: 'eq', col: 'events.userId', val: 'u1' },
      ],
    })
    expect(rows).toEqual(
      new Map([
        [EVENT_ID, ROW],
        [OTHER_ID, { ...ROW, title: 'Glaze firing' }],
      ]),
    )
  })

  it('leaves out an id that is not one of the caller’s events', async () => {
    mockWhere.mockResolvedValueOnce([{ id: EVENT_ID, ...ROW }])
    const rows = await readChatTargets('u1', [EVENT_ID, OTHER_ID])
    expect([...rows.keys()]).toEqual([EVENT_ID])
  })

  it('reads nothing for no ids', async () => {
    await expect(readChatTargets('u1', [])).resolves.toEqual(new Map())
    expect(mockSelect).not.toHaveBeenCalled()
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

describe('added blocks follow the setting stored now', () => {
  const HELD = { id: 'n1', kind: 'note', text: 'Bring an apron', shared: true }
  const SENT = [
    { ...NOTE, shared: true },
    { ...NOTE, id: 'n3', shared: false },
  ]
  const row = { ...ROW, details: [HELD] }
  const adding = {
    entityId: EVENT_ID,
    operation: 'update',
    version: eventVersion(row),
    changes: { addDetails: SENT },
  }
  const asked = { ...adding, sharingAsked: true }

  beforeEach(() => {
    mockLimit.mockResolvedValue([row])
  })

  it.each([
    ['off', 'no mark', false, adding, false],
    ['on', 'no mark', true, adding, true],
    ['off', 'the mark', false, asked, true],
    ['on', 'the mark', true, asked, true],
  ])('with the setting %s and %s', async (_setting, _mark, setting, input, shared) => {
    settingNow(setting)
    // The event's own block and the one sent as not shared stay as they are.
    const update = { id: EVENT_ID, details: [HELD, { ...SENT[0], shared }, SENT[1]] }
    await expect(confirmChatAction('u1', input)).resolves.toEqual({ done: true })
    expect(updateChatEvent).toHaveBeenLastCalledWith('u1', update, 'counted')
    await expect(confirmChatActions('u1', [input])).resolves.toEqual({ results: [{ done: true }] })
    expect(updateChatEvent).toHaveBeenLastCalledWith('u1', update, 'counted')
  })

  it("reads the caller's own setting, and only for a block sent shared without the mark", async () => {
    await confirmChatAction('u1', adding)
    expect(getSharingDefaults).toHaveBeenCalledExactlyOnceWith('u1')
    await confirmChatAction('u1', asked)
    await confirmChatAction('u1', { ...adding, changes: { addDetails: [SENT[1]] } })
    await confirmChatAction('u1', { ...adding, changes: { title: 'Glazing' } })
    expect(getSharingDefaults).toHaveBeenCalledOnce()
  })

  it.each([false, 'true', null])('refuses the mark %s before any read', async (sharingAsked) => {
    const input = { ...adding, sharingAsked }
    await expect(confirmChatAction('u1', input)).resolves.toEqual({ refused: 'failed' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('writes nothing when the setting cannot be read', async () => {
    vi.mocked(getSharingDefaults).mockRejectedValue(new Error('connection reset'))
    await expect(confirmChatActions('u1', [adding])).resolves.toEqual({
      results: [{ refused: 'failed' }],
    })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })
})

describe('confirmChatActions (Confirm all)', () => {
  const OTHER_ID = '7c2e3b5f-2d4e-4f6a-9b8c-0d1e2f3a4b5c'
  const FIXED_ID = '8d3f4c6a-3e5f-4a7b-8c9d-1e2f3a4b5c6d'
  const update = {
    entityId: EVENT_ID,
    operation: 'update',
    version: eventVersion(ROW),
    changes: { startAt: '2031-05-09T17:00:00.000Z', endAt: '2031-05-09T18:00:00.000Z' },
  }
  const remove = { entityId: OTHER_ID, operation: 'delete', version: eventVersion(ROW) }
  const removeFixed = { ...remove, entityId: FIXED_ID }

  /** The stored row per id the batch reads, as the caller's own. */
  function rows(byId: Readonly<Record<string, object | undefined>>): void {
    mockWhere.mockImplementation((where: { args: Array<{ val: string }> }) => ({
      limit: async () => {
        const row = byId[where.args[0]!.val]
        return row === undefined ? [] : [row]
      },
    }))
  }

  beforeEach(() => {
    mockWhere.mockReset().mockReturnValue({ limit: mockLimit })
  })

  it('counts the whole batch against the limiter once, before any read', async () => {
    await confirmChatActions('u1', [update, remove])
    expect(countChatConfirm).toHaveBeenCalledExactlyOnceWith('u1')
    expect(mockSelect).toHaveBeenCalledTimes(2)
    expect(vi.mocked(countChatConfirm).mock.invocationCallOrder[0]).toBeLessThan(
      mockSelect.mock.invocationCallOrder[0]!,
    )
  })

  it('writes each item as already counted, so none runs the limiter again', async () => {
    await expect(confirmChatActions('u1', [update, remove])).resolves.toEqual({
      results: [{ done: true }, { done: true }],
    })
    expect(updateChatEvent).toHaveBeenCalledExactlyOnceWith(
      'u1',
      { id: EVENT_ID, startAt: update.changes.startAt, endAt: update.changes.endAt },
      'counted',
    )
    expect(deleteChatEvent).toHaveBeenCalledExactlyOnceWith('u1', OTHER_ID, 'counted')
  })

  it('reads and writes nothing when the limiter refuses, failing closed', async () => {
    vi.mocked(countChatConfirm).mockResolvedValue(false)
    await expect(confirmChatActions('u1', [update, remove])).resolves.toEqual({
      refused: 'failed',
    })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['no input', undefined],
    ['a single proposal that is not a list', update],
    ['an empty list', []],
    ['more than the cap', Array.from({ length: MAX_BULK_ACTIONS + 1 }, () => remove)],
  ])('refuses %s before the limiter and any read, writing nothing', async (_label, input) => {
    await expect(confirmChatActions('u1', input)).resolves.toEqual({ refused: 'failed' })
    expect(countChatConfirm).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('takes a batch at the cap, still counted once', async () => {
    const batch = Array.from({ length: MAX_BULK_ACTIONS }, () => remove)
    const made = await confirmChatActions('u1', batch)
    expect(made).toEqual({ results: batch.map(() => ({ done: true })) })
    expect(countChatConfirm).toHaveBeenCalledTimes(1)
  })

  it('answers each item on its own: done, refused fixed, changed, missing or malformed', async () => {
    rows({
      [EVENT_ID]: ROW,
      [OTHER_ID]: { ...ROW, title: 'Pottery (moved)' },
      [FIXED_ID]: { ...ROW, fixed: true },
    })
    const gone = { ...remove, entityId: '9e4a5d7b-4f6a-4b8c-9d0e-2f3a4b5c6d7e' }
    const malformed = { ...remove, userId: 'u2' }
    await expect(
      confirmChatActions('u1', [update, removeFixed, remove, gone, malformed]),
    ).resolves.toEqual({
      results: [
        { done: true },
        { refused: 'fixed' },
        { refused: 'changed' },
        { refused: 'missing' },
        { refused: 'failed' },
      ],
    })
    expect(updateChatEvent).toHaveBeenCalledTimes(1)
    expect(deleteChatEvent).not.toHaveBeenCalled()
  })

  it('refuses a fixed event in a batch exactly as a single confirm does', async () => {
    rows({ [FIXED_ID]: { ...ROW, fixed: true } })
    const fixedUpdate = { ...update, entityId: FIXED_ID }
    await expect(confirmChatActions('u1', [removeFixed, fixedUpdate])).resolves.toEqual({
      results: [{ refused: 'fixed' }, { refused: 'fixed' }],
    })
    vi.mocked(deleteChatEvent).mockResolvedValueOnce({
      error: 'That event is fixed; you can change it yourself.',
    })
    rows({ [OTHER_ID]: ROW })
    // Fixed between the read and the write: the write's own WHERE refuses it.
    await expect(confirmChatActions('u1', [remove])).resolves.toEqual({
      results: [{ refused: 'fixed' }],
    })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  it('keeps the other items when one write throws, reporting it as failed', async () => {
    rows({ [EVENT_ID]: ROW, [OTHER_ID]: ROW })
    const thrown = new Error('connection reset')
    vi.mocked(updateChatEvent).mockRejectedValueOnce(thrown)
    await expect(confirmChatActions('u1', [update, remove])).resolves.toEqual({
      results: [{ refused: 'failed' }, { done: true }],
    })
    expect(reportError).toHaveBeenCalledExactlyOnceWith(thrown)
    expect(deleteChatEvent).toHaveBeenCalledOnce()
  })

  it('reads every row as the caller', async () => {
    rows({})
    await confirmChatActions('u2', [update])
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: 'u2' },
      ],
    })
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
