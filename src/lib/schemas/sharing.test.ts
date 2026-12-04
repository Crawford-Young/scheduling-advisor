import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { detailBlocksSchema, parseStoredDetails } from './detail-blocks'
import { createEventSchema, updateEventSchema } from './event'
import { createSeriesSchema, updateSeriesSchema } from './series'
import { updateWakeSleepSchema } from './calendar-prefs'

// cybond-specs#8 — schema surface of per-detail visibility.

const PLAN = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}
const CHECKLIST_BASE = {
  id: 'c1',
  kind: 'checklist',
  label: 'Bring',
  items: [{ id: 'i1', text: 'Passport', done: false }],
}
const BASES: readonly Record<string, unknown>[] = [
  { id: 'n1', kind: 'note', text: 'Bring water' },
  CHECKLIST_BASE,
  { id: 'l1', kind: 'link', label: 'Agenda', url: 'https://example.com/agenda' },
  { id: 'x1', kind: 'exercise', plan: PLAN },
]

describe('detail block `shared` flag', () => {
  it.each(BASES.map((b) => [b.kind as string, b] as const))(
    '%s: absent shared parses as false (stored pre-#8 blocks stay valid)',
    (_kind, base) => {
      const r = detailBlocksSchema.safeParse([base])
      expect(r.success).toBe(true)
      expect(r.success && r.data[0]).toEqual({ ...base, shared: false })
    },
  )

  it.each(BASES.map((b) => [b.kind as string, b] as const))(
    '%s: shared true is kept, shared false is kept',
    (_kind, base) => {
      const on = detailBlocksSchema.safeParse([{ ...base, shared: true }])
      const off = detailBlocksSchema.safeParse([{ ...base, shared: false }])
      expect(on.success && (on.data[0] as { shared: boolean }).shared).toBe(true)
      expect(off.success && (off.data[0] as { shared: boolean }).shared).toBe(false)
    },
  )

  it.each(BASES.map((b) => [b.kind as string, b] as const))(
    '%s: a non-boolean shared is rejected',
    (_kind, base) => {
      for (const bad of ['true', 1, 0, null, {}]) {
        expect(detailBlocksSchema.safeParse([{ ...base, shared: bad }]).success).toBe(false)
      }
    },
  )

  it.each(BASES.map((b) => [b.kind as string, b] as const))(
    '%s: an extra key still rejects alongside shared',
    (_kind, base) => {
      expect(detailBlocksSchema.safeParse([{ ...base, shared: true, extra: 1 }]).success).toBe(
        false,
      )
    },
  )

  it('parseStoredDetails returns shared:false for a stored block with no key', () => {
    expect(parseStoredDetails([BASES[0]], 'event')).toEqual([{ ...BASES[0], shared: false }])
  })
})

describe('event / series location and description visibility fields', () => {
  const SERIES = { title: 'S', freq: 'daily', startMinutes: 540, durationMin: 30 }

  it('createEventSchema accepts boolean flags and omission', () => {
    expect(createEventSchema.safeParse({ title: 'x' }).success).toBe(true)
    const r = createEventSchema.safeParse({
      title: 'x',
      locationVisible: true,
      descriptionVisible: false,
    })
    expect(r.success && r.data).toMatchObject({ locationVisible: true, descriptionVisible: false })
  })

  it('createEventSchema leaves omitted flags undefined (the server resolves the default)', () => {
    const r = createEventSchema.safeParse({ title: 'x' })
    expect(r.success && r.data.locationVisible).toBeUndefined()
    expect(r.success && r.data.descriptionVisible).toBeUndefined()
  })

  it('createEventSchema rejects non-boolean flags', () => {
    expect(createEventSchema.safeParse({ title: 'x', locationVisible: 'yes' }).success).toBe(false)
    expect(createEventSchema.safeParse({ title: 'x', descriptionVisible: 1 }).success).toBe(false)
  })

  it('updateEventSchema accepts the flags', () => {
    const r = updateEventSchema.safeParse({
      id: crypto.randomUUID(),
      locationVisible: true,
      descriptionVisible: true,
    })
    expect(r.success && r.data).toMatchObject({ locationVisible: true, descriptionVisible: true })
  })

  it('createSeriesSchema accepts the flags and leaves them undefined when omitted', () => {
    const on = createSeriesSchema.safeParse({
      ...SERIES,
      locationVisible: true,
      descriptionVisible: true,
    })
    expect(on.success && on.data).toMatchObject({ locationVisible: true, descriptionVisible: true })
    const off = createSeriesSchema.safeParse(SERIES)
    expect(off.success && off.data.locationVisible).toBeUndefined()
  })

  it('updateSeriesSchema accepts the flags', () => {
    const r = updateSeriesSchema.safeParse({
      id: crypto.randomUUID(),
      locationVisible: false,
      descriptionVisible: true,
    })
    expect(r.success && r.data).toMatchObject({ locationVisible: false, descriptionVisible: true })
  })
})

describe('updateWakeSleepSchema — shareDetailsByDefault', () => {
  const BASE = { workingHoursStart: 540, workingHoursEnd: 1020 }

  it('accepts true and false', () => {
    for (const value of [true, false]) {
      const r = updateWakeSleepSchema.safeParse({ ...BASE, shareDetailsByDefault: value })
      expect(r.success && r.data.shareDetailsByDefault).toBe(value)
    }
  })

  it('is optional', () => {
    const r = updateWakeSleepSchema.safeParse(BASE)
    expect(r.success).toBe(true)
    expect(r.success && r.data.shareDetailsByDefault).toBeUndefined()
  })

  it('rejects a non-boolean', () => {
    expect(updateWakeSleepSchema.safeParse({ ...BASE, shareDetailsByDefault: 'yes' }).success).toBe(
      false,
    )
  })
})
