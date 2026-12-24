import { describe, it, expect } from 'vitest'
import {
  createEventSchema,
  deleteEventSchema,
  eventChangeSchema,
  updateEventSchema,
} from '@/lib/schemas/event'

describe('createEventSchema — fixed', () => {
  it('accepts and passes through fixed', () => {
    const r = createEventSchema.safeParse({ title: 'Work', fixed: true })
    expect(r.success && r.data.fixed).toBe(true)
  })

  it('leaves fixed undefined when omitted (DB default false)', () => {
    const r = createEventSchema.safeParse({ title: 'Work' })
    expect(r.success && r.data.fixed).toBeUndefined()
  })
})

describe('event schemas — reminders', () => {
  it('createEventSchema accepts an offered lead time and passes it through', () => {
    const r = createEventSchema.safeParse({ title: 'Run', remindMinutesBefore: 0 })
    expect(r.success && r.data.remindMinutesBefore).toBe(0)
  })

  it('createEventSchema rejects a lead time that is not offered', () => {
    const r = createEventSchema.safeParse({ title: 'Run', remindMinutesBefore: 15 })
    expect(r.success).toBe(false)
  })

  it('updateEventSchema accepts null (reminder off)', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), remindMinutesBefore: null })
    expect(r.success && r.data.remindMinutesBefore).toBeNull()
  })
})

describe('createEventSchema', () => {
  it('accepts a minimal payload', () => {
    const r = createEventSchema.safeParse({ title: 'Standalone dentist visit' })
    expect(r.success).toBe(true)
  })

  it('strips a legacy activityId key (activities retired, migration 0028)', () => {
    const r = createEventSchema.safeParse({ title: 'Gym', activityId: crypto.randomUUID() })
    expect(r.success).toBe(true)
    expect(r.success && 'activityId' in r.data).toBe(false)
  })

  it('accepts full optional fields', () => {
    const r = createEventSchema.safeParse({
      title: 'Gym session',
      tracked: true,
      weeklyTarget: 3,
      startAt: '2026-07-20T09:00:00.000Z',
      endAt: '2026-07-20T10:00:00.000Z',
      allDay: false,
      color: 'blue',
      location: 'Downtown gym',
      description: 'leg day',
    })
    expect(r.success).toBe(true)
  })

  it('rejects an empty title', () => {
    const r = createEventSchema.safeParse({ title: '' })
    expect(r.success).toBe(false)
  })

  it('rejects a non-datetime startAt', () => {
    const r = createEventSchema.safeParse({ title: 'x', startAt: 'not-a-date' })
    expect(r.success).toBe(false)
  })
})

describe('createEventSchema — habit tracking', () => {
  it('accepts tracked with a weekly target', () => {
    const r = createEventSchema.safeParse({ title: 'Run', tracked: true, weeklyTarget: 3 })
    expect(r.success && r.data).toMatchObject({ tracked: true, weeklyTarget: 3 })
  })

  it('accepts omitted tracking fields and a null weekly target', () => {
    expect(createEventSchema.safeParse({ title: 'x' }).success).toBe(true)
    expect(createEventSchema.safeParse({ title: 'x', weeklyTarget: null }).success).toBe(true)
  })

  it.each([0, -1, 1.5, 51, '3'])('rejects weeklyTarget %s', (weeklyTarget) => {
    expect(createEventSchema.safeParse({ title: 'x', weeklyTarget }).success).toBe(false)
  })

  it('accepts the weekly-target bounds 1 and 50', () => {
    expect(createEventSchema.safeParse({ title: 'x', weeklyTarget: 1 }).success).toBe(true)
    expect(createEventSchema.safeParse({ title: 'x', weeklyTarget: 50 }).success).toBe(true)
  })

  it('rejects a non-boolean tracked', () => {
    expect(createEventSchema.safeParse({ title: 'x', tracked: 'yes' }).success).toBe(false)
  })
})

describe('createEventSchema — visibility', () => {
  it.each(['public', 'friends', 'busy', 'private'] as const)(
    'accepts visibility "%s"',
    (visibility) => {
      const r = createEventSchema.safeParse({ title: 'x', visibility })
      expect(r.success).toBe(true)
    },
  )

  it('accepts an omitted visibility (server resolves the default)', () => {
    const r = createEventSchema.safeParse({ title: 'x' })
    expect(r.success).toBe(true)
  })

  it('rejects an unknown visibility value', () => {
    const r = createEventSchema.safeParse({ title: 'x', visibility: 'secret' })
    expect(r.success).toBe(false)
  })
})

describe('createEventSchema — duplicateOf', () => {
  const SOURCE_ID = '11111111-2222-4333-8444-555555555555'

  it('keeps a source id', () => {
    const r = createEventSchema.parse({ title: 'x', duplicateOf: SOURCE_ID })
    expect(r.duplicateOf).toBe(SOURCE_ID)
  })

  it('leaves it out of a create that is no duplicate', () => {
    expect(createEventSchema.parse({ title: 'x' })).not.toHaveProperty('duplicateOf')
  })

  it.each([['not-an-id'], [42], [null]])(
    'reads %j as an unknown source instead of failing the create',
    (duplicateOf) => {
      const r = createEventSchema.safeParse({ title: 'x', duplicateOf })
      expect(r.success).toBe(true)
      expect(r.data?.duplicateOf).toBeNull()
    },
  )

  it('is not part of an update', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000'
    const r = updateEventSchema.parse({ id, duplicateOf: id })
    expect(r).not.toHaveProperty('duplicateOf')
  })
})

describe('createEventSchema — endAt > startAt refinement (A9 hardening)', () => {
  it('rejects endAt before startAt', () => {
    const r = createEventSchema.safeParse({
      title: 'Backwards',
      startAt: '2026-07-20T19:00:00.000Z',
      endAt: '2026-07-20T18:00:00.000Z',
    })
    expect(r.success).toBe(false)
  })

  it('rejects endAt equal to startAt (zero-duration is not a valid event)', () => {
    const r = createEventSchema.safeParse({
      title: 'Zero duration',
      startAt: '2026-07-20T19:00:00.000Z',
      endAt: '2026-07-20T19:00:00.000Z',
    })
    expect(r.success).toBe(false)
  })

  it('accepts endAt after startAt', () => {
    const r = createEventSchema.safeParse({
      title: 'Normal',
      startAt: '2026-07-20T18:00:00.000Z',
      endAt: '2026-07-20T19:00:00.000Z',
    })
    expect(r.success).toBe(true)
  })

  it('accepts a startAt with no endAt (no cross-field check when one side is absent)', () => {
    const r = createEventSchema.safeParse({
      title: 'Only start',
      startAt: '2026-07-20T18:00:00.000Z',
    })
    expect(r.success).toBe(true)
  })

  it('accepts an endAt with no startAt (no cross-field check when one side is absent)', () => {
    const r = createEventSchema.safeParse({
      title: 'Only end',
      endAt: '2026-07-20T19:00:00.000Z',
    })
    expect(r.success).toBe(true)
  })

  it('accepts neither startAt nor endAt (unscheduled/all-day event)', () => {
    const r = createEventSchema.safeParse({ title: 'Someday' })
    expect(r.success).toBe(true)
  })
})

describe('updateEventSchema', () => {
  it('accepts an id-only payload', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID() })
    expect(r.success).toBe(true)
  })

  it('accepts a status update', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), status: 'completed' })
    expect(r.success).toBe(true)
  })

  it('rejects an invalid status', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), status: 'archived' })
    expect(r.success).toBe(false)
  })

  it('accepts a fixed flag and passes it through', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), fixed: true })
    expect(r.success && r.data.fixed).toBe(true)
  })

  it('rejects a non-boolean fixed', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), fixed: 'yes' })
    expect(r.success).toBe(false)
  })

  it('no longer carries locked (replaced by fixed)', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), locked: true })
    expect(r.success && 'locked' in r.data).toBe(false)
  })

  it('accepts a tracking update', () => {
    const r = updateEventSchema.safeParse({
      id: crypto.randomUUID(),
      tracked: false,
      weeklyTarget: null,
    })
    expect(r.success).toBe(true)
  })

  it('rejects an out-of-range weeklyTarget update', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), weeklyTarget: 0 })
    expect(r.success).toBe(false)
  })

  it('accepts a visibility update', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), visibility: 'public' })
    expect(r.success).toBe(true)
  })

  it('rejects an invalid visibility value', () => {
    const r = updateEventSchema.safeParse({ id: crypto.randomUUID(), visibility: 'secret' })
    expect(r.success).toBe(false)
  })

  it('rejects a non-uuid id', () => {
    const r = updateEventSchema.safeParse({ id: 'nope' })
    expect(r.success).toBe(false)
  })

  it('accepts a payload with endAt before startAt at the schema layer — cross-field enforcement is merge-then-validate in updateEvent (server/actions/events.ts), not this partial schema', () => {
    const r = updateEventSchema.safeParse({
      id: crypto.randomUUID(),
      startAt: '2026-07-20T19:00:00.000Z',
      endAt: '2026-07-20T18:00:00.000Z',
    })
    expect(r.success).toBe(true)
  })
})

describe('deleteEventSchema', () => {
  it('accepts a valid uuid id', () => {
    const r = deleteEventSchema.safeParse({ id: crypto.randomUUID() })
    expect(r.success).toBe(true)
  })

  it('rejects a non-uuid id', () => {
    const r = deleteEventSchema.safeParse({ id: 'nope' })
    expect(r.success).toBe(false)
  })
})

describe('event schemas — details', () => {
  const details = [{ id: 'n1', kind: 'note', text: 'Bring the form', shared: false }]

  it('createEventSchema accepts valid details and keeps them', () => {
    const r = createEventSchema.safeParse({ title: 'Visit', details })
    expect(r.success).toBe(true)
    expect(r.success && r.data.details).toEqual(details)
  })

  it('createEventSchema leaves details optional', () => {
    const r = createEventSchema.safeParse({ title: 'Visit' })
    expect(r.success).toBe(true)
  })

  it('createEventSchema rejects an invalid details list', () => {
    expect(
      createEventSchema.safeParse({ title: 'Visit', details: [{ id: 'x', kind: 'mystery' }] })
        .success,
    ).toBe(false)
    expect(
      createEventSchema.safeParse({
        title: 'Visit',
        details: [{ id: 'l', kind: 'link', label: 'Site', url: 'http://example.com' }],
      }).success,
    ).toBe(false)
  })

  it('updateEventSchema takes the ids of the blocks whose Shared changed; a create has none', () => {
    const update = { id: '11111111-1111-4111-8111-111111111111', details }
    const r = updateEventSchema.safeParse({ ...update, detailsSharedChanged: ['n1'] })
    expect(r.success && r.data.detailsSharedChanged).toEqual(['n1'])
    for (const ids of ['n1', [''], Array.from({ length: 21 }, (_, i) => `n${i}`)]) {
      expect(updateEventSchema.safeParse({ ...update, detailsSharedChanged: ids }).success).toBe(
        false,
      )
    }
    expect(createEventSchema.shape).not.toHaveProperty('detailsSharedChanged')
    expect(eventChangeSchema.shape).not.toHaveProperty('detailsSharedChanged')
  })

  it('updateEventSchema accepts valid details and rejects an invalid list', () => {
    const id = crypto.randomUUID()
    expect(updateEventSchema.safeParse({ id, details }).success).toBe(true)
    expect(updateEventSchema.safeParse({ id, details: 'nope' }).success).toBe(false)
  })
})
