import { describe, it, expect } from 'vitest'
import {
  SERIES_SLOT_CLASH_ERROR,
  seriesFreqSchema,
  createSeriesSchema,
  updateSeriesSchema,
  deleteSeriesSchema,
  keptFixedOccurrencesSchema,
  createDaySeriesSchema,
  canonicalSeriesTimeZone,
  wallClockSlotSchema,
} from '@/lib/schemas/series'
import {
  MAX_COLOR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from '@/lib/schemas/event'

const base = {
  title: 'Standup',
  startMinutes: 540,
  durationMin: 30,
}

describe('seriesFreqSchema', () => {
  it('accepts the four frequencies', () => {
    for (const freq of ['daily', 'weekly', 'monthly', 'yearly']) {
      expect(seriesFreqSchema.safeParse(freq).success).toBe(true)
    }
  })

  it('rejects an unknown frequency', () => {
    expect(seriesFreqSchema.safeParse('hourly').success).toBe(false)
  })
})

describe('createSeriesSchema — valid payloads per freq', () => {
  it('accepts a daily series', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily' })
    expect(r.success).toBe(true)
  })

  it('accepts a weekly series with weekdays', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [1, 3, 5] })
    expect(r.success).toBe(true)
  })

  it('accepts a weekly series including Sunday and Saturday', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [0, 6] })
    expect(r.success).toBe(true)
  })

  it('accepts a monthly day-of-month series', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'monthly', dayOfMonth: 15 })
    expect(r.success).toBe(true)
  })

  it('accepts a monthly nth-weekday series (3rd Thursday)', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'monthly',
      nthOrdinal: 3,
      nthWeekday: 4,
    })
    expect(r.success).toBe(true)
  })

  it('accepts a monthly last-weekday series (nthOrdinal -1)', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'monthly',
      nthOrdinal: -1,
      nthWeekday: 5,
    })
    expect(r.success).toBe(true)
  })

  it('accepts a yearly series with month + dayOfMonth', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'yearly', month: 3, dayOfMonth: 5 })
    expect(r.success).toBe(true)
  })

  it('accepts all optional fill fields', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'daily',
      tracked: true,
      weeklyTarget: 7,
      description: 'Daily huddle',
      location: 'Zoom',
      color: 'blue',
      timeZone: 'America/New_York',
      until: '2026-12-31',
    })
    expect(r.success).toBe(true)
  })

  it('accepts an anchorStartAt input-only field', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'weekly',
      weekdays: [3],
      anchorStartAt: '2026-09-03T09:00:00.000Z',
    })
    expect(r.success).toBe(true)
  })
})

describe('createSeriesSchema — habit tracking', () => {
  it('accepts tracked with a weekly target', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'daily',
      tracked: true,
      weeklyTarget: 5,
    })
    expect(r.success && r.data).toMatchObject({ tracked: true, weeklyTarget: 5 })
  })

  it.each([0, 51, 2.5])('rejects weeklyTarget %s', (weeklyTarget) => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', weeklyTarget })
    expect(r.success).toBe(false)
  })

  it('strips a legacy activityId key (activities retired, migration 0028)', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'daily',
      activityId: crypto.randomUUID(),
    })
    expect(r.success && 'activityId' in r.data).toBe(false)
  })
})

describe('createSeriesSchema — fixed', () => {
  it('accepts and passes through fixed', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', fixed: true })
    expect(r.success && r.data.fixed).toBe(true)
  })

  it('rejects a non-boolean fixed', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', fixed: 1 })
    expect(r.success).toBe(false)
  })

  it('updateSeriesSchema accepts fixed on a partial payload', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), fixed: false })
    expect(r.success && r.data.fixed).toBe(false)
  })
})

describe('createSeriesSchema — reminders', () => {
  it('accepts an offered lead time and passes it through', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', remindMinutesBefore: 30 })
    expect(r.success && r.data.remindMinutesBefore).toBe(30)
  })

  it('rejects a lead time that is not offered', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', remindMinutesBefore: 20 })
    expect(r.success).toBe(false)
  })

  it('updateSeriesSchema accepts null (reminder off) on a partial payload', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), remindMinutesBefore: null })
    expect(r.success && r.data.remindMinutesBefore).toBeNull()
  })
})

describe('createSeriesSchema — visibility', () => {
  it.each(['public', 'friends', 'busy', 'private'] as const)(
    'accepts visibility "%s"',
    (visibility) => {
      const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', visibility })
      expect(r.success).toBe(true)
    },
  )

  it('accepts an omitted visibility (server resolves the default)', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily' })
    expect(r.success).toBe(true)
  })

  it('rejects an unknown visibility value', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', visibility: 'secret' })
    expect(r.success).toBe(false)
  })
})

describe('createSeriesSchema — boundary values', () => {
  it('accepts startMinutes 0', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', startMinutes: 0 }).success).toBe(
      true,
    )
  })

  it('accepts startMinutes 1439', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', startMinutes: 1439 }).success,
    ).toBe(true)
  })

  it('rejects startMinutes 1440', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', startMinutes: 1440 }).success,
    ).toBe(false)
  })

  it('rejects negative startMinutes', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', startMinutes: -1 }).success).toBe(
      false,
    )
  })

  it('accepts durationMin 1', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', durationMin: 1 }).success).toBe(
      true,
    )
  })

  it('rejects durationMin 0', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', durationMin: 0 }).success).toBe(
      false,
    )
  })

  it('rejects a weekday above 6', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [7] }).success).toBe(
      false,
    )
  })

  it('rejects nthOrdinal above 4', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'monthly', nthOrdinal: 5, nthWeekday: 1 })
        .success,
    ).toBe(false)
  })

  it('rejects nthOrdinal 0', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'monthly', nthOrdinal: 0, nthWeekday: 1 })
        .success,
    ).toBe(false)
  })

  it('rejects dayOfMonth above 31', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'monthly', dayOfMonth: 32 }).success).toBe(
      false,
    )
  })

  it('rejects month above 12', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'yearly', month: 13, dayOfMonth: 1 }).success,
    ).toBe(false)
  })
})

describe('createSeriesSchema — superRefine per-freq validity', () => {
  it('rejects daily with weekdays', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', weekdays: [1] }).success).toBe(
      false,
    )
  })

  it('rejects daily with dayOfMonth', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', dayOfMonth: 5 }).success).toBe(
      false,
    )
  })

  it('rejects weekly without weekdays', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'weekly' }).success).toBe(false)
  })

  it('rejects weekly with an empty weekdays array', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [] }).success).toBe(
      false,
    )
  })

  it('rejects weekly with a stray month field', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [1], month: 3 }).success,
    ).toBe(false)
  })

  it('rejects monthly with both modes present', () => {
    expect(
      createSeriesSchema.safeParse({
        ...base,
        freq: 'monthly',
        dayOfMonth: 15,
        nthOrdinal: 2,
        nthWeekday: 3,
      }).success,
    ).toBe(false)
  })

  it('rejects monthly with neither mode present', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'monthly' }).success).toBe(false)
  })

  it('rejects monthly nth mode missing nthWeekday', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'monthly', nthOrdinal: 2 }).success).toBe(
      false,
    )
  })

  it('rejects monthly nth mode missing nthOrdinal', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'monthly', nthWeekday: 2 }).success).toBe(
      false,
    )
  })

  it('rejects monthly with a stray weekdays field', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'monthly', dayOfMonth: 15, weekdays: [1] })
        .success,
    ).toBe(false)
  })

  it('rejects yearly missing month', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'yearly', dayOfMonth: 5 }).success).toBe(
      false,
    )
  })

  it('rejects yearly missing dayOfMonth', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'yearly', month: 3 }).success).toBe(false)
  })

  it('rejects yearly with a stray nthOrdinal field', () => {
    expect(
      createSeriesSchema.safeParse({
        ...base,
        freq: 'yearly',
        month: 3,
        dayOfMonth: 5,
        nthOrdinal: 2,
      }).success,
    ).toBe(false)
  })
})

describe('createSeriesSchema — exhaustive stray wrong-freq field rejection', () => {
  it('rejects daily with nthOrdinal', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', nthOrdinal: 2 }).success).toBe(
      false,
    )
  })

  it('rejects daily with nthWeekday', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', nthWeekday: 2 }).success).toBe(
      false,
    )
  })

  it('rejects daily with month', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', month: 3 }).success).toBe(false)
  })

  it('rejects weekly with dayOfMonth', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [1], dayOfMonth: 5 })
        .success,
    ).toBe(false)
  })

  it('rejects weekly with nthOrdinal', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [1], nthOrdinal: 2 })
        .success,
    ).toBe(false)
  })

  it('rejects weekly with nthWeekday', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'weekly', weekdays: [1], nthWeekday: 2 })
        .success,
    ).toBe(false)
  })

  it('rejects monthly day-mode with a stray month field', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'monthly', dayOfMonth: 15, month: 3 }).success,
    ).toBe(false)
  })

  it('rejects yearly with a stray weekdays field', () => {
    expect(
      createSeriesSchema.safeParse({
        ...base,
        freq: 'yearly',
        month: 3,
        dayOfMonth: 5,
        weekdays: [1],
      }).success,
    ).toBe(false)
  })

  it('rejects yearly with a stray nthWeekday field', () => {
    expect(
      createSeriesSchema.safeParse({
        ...base,
        freq: 'yearly',
        month: 3,
        dayOfMonth: 5,
        nthWeekday: 2,
      }).success,
    ).toBe(false)
  })
})

describe('createSeriesSchema — misc field validation', () => {
  it('rejects an empty title', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', title: '' }).success).toBe(false)
  })

  it('accepts a valid IANA timeZone', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', timeZone: 'Europe/London' }).success,
    ).toBe(true)
  })

  it('rejects a garbage timeZone', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', timeZone: 'Middle/Earth' }).success,
    ).toBe(false)
  })

  it('stores a zone alias in the spelling Intl resolves', () => {
    const parsed = createSeriesSchema.parse({ ...base, freq: 'daily', timeZone: 'US/Eastern' })
    expect(parsed.timeZone).toBe('America/New_York')
    expect(createSeriesSchema.parse({ ...base, freq: 'daily', timeZone: 'utc' }).timeZone).toBe(
      'UTC',
    )
  })

  it.each(['-0500', '+02:00', '-05:00', '+0200', '5', '0530', 'Z'])(
    'refuses "%s": a raw offset or no zone name',
    (timeZone) => {
      expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', timeZone }).success).toBe(false)
    },
  )

  it('is no part of an update: a sent zone is dropped', () => {
    const id = '11111111-1111-4111-8111-111111111111'
    expect(updateSeriesSchema.parse({ id, title: 'Swim', timeZone: 'Asia/Kolkata' })).toEqual({
      id,
      title: 'Swim',
    })
  })

  it('refuses an offset in a day series', () => {
    const day = {
      title: 'Drag',
      startMinutes: 540,
      durationMin: 30,
      weekdays: [1],
      anchorStartAt: '2027-01-04T09:00:00Z',
      until: '2027-01-04T10:00:00Z',
    }
    expect(createDaySeriesSchema.safeParse({ ...day, timeZone: '-0500' }).success).toBe(false)
    expect(createDaySeriesSchema.parse({ ...day, timeZone: 'US/Pacific' }).timeZone).toBe(
      'America/Los_Angeles',
    )
  })

  it.each([
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['Asia/Kolkata', 'Asia/Kolkata'],
    ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
    ['Europe/Paris', 'Europe/Paris'],
    ['UTC', 'UTC'],
    ['Etc/GMT+5', 'Etc/GMT+5'],
    ['EST5EDT', 'America/New_York'],
    ['CST6CDT', 'America/Chicago'],
    ['MST7MDT', 'America/Denver'],
    ['PST8PDT', 'America/Los_Angeles'],
  ])('canonicalSeriesTimeZone(%s) is %s', (input, expected) => {
    expect(canonicalSeriesTimeZone(input)).toBe(expected)
  })

  it.each(['', '-0500', 'Middle/Earth', 'x'.repeat(65)])(
    'canonicalSeriesTimeZone refuses %j',
    (input) => {
      expect(canonicalSeriesTimeZone(input)).toBeNull()
    },
  )

  it('accepts a null timeZone', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', timeZone: null }).success).toBe(
      true,
    )
  })
})

describe('createDaySeriesSchema sharing', () => {
  it('keeps the per-detail switches of a day series, and leaves omitted ones out', () => {
    const day = {
      title: 'Drag',
      startMinutes: 540,
      durationMin: 30,
      weekdays: [1],
      timeZone: 'UTC',
      anchorStartAt: '2027-01-04T09:00:00Z',
      until: '2027-01-04T10:00:00Z',
    }
    expect(
      createDaySeriesSchema.parse({ ...day, locationVisible: false, descriptionVisible: true }),
    ).toMatchObject({ locationVisible: false, descriptionVisible: true })
    const omitted = createDaySeriesSchema.parse(day)
    expect(omitted).not.toHaveProperty('locationVisible')
    expect(omitted).not.toHaveProperty('descriptionVisible')
    expect(omitted).not.toHaveProperty('duplicateOf')
  })

  it("keeps a Duplicate's source id, and reads a malformed one as an unknown source", () => {
    const day = {
      title: 'Drag',
      startMinutes: 540,
      durationMin: 30,
      weekdays: [1],
      timeZone: 'UTC',
      anchorStartAt: '2027-01-04T09:00:00Z',
      until: '2027-01-04T10:00:00Z',
    }
    const sourceId = '11111111-2222-4333-8444-555555555555'
    expect(createDaySeriesSchema.parse({ ...day, duplicateOf: sourceId }).duplicateOf).toBe(
      sourceId,
    )
    expect(createDaySeriesSchema.parse({ ...day, duplicateOf: 'chip-1' }).duplicateOf).toBeNull()
  })
})

describe('updateSeriesSchema', () => {
  it('accepts a partial payload with only id + title', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), title: 'New name' })
    expect(r.success).toBe(true)
  })

  it('rejects a non-uuid id', () => {
    const r = updateSeriesSchema.safeParse({ id: 'nope', title: 'x' })
    expect(r.success).toBe(false)
  })

  it('rejects a missing id', () => {
    const r = updateSeriesSchema.safeParse({ title: 'x' })
    expect(r.success).toBe(false)
  })

  // #609: a non-positive length is refused before any read or write.
  it.each([0, -30])('rejects durationMin %i', (durationMin) => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), durationMin })
    expect(r.success).toBe(false)
  })

  it('accepts an updated freq without the per-freq cross-field rules', () => {
    // updateSeriesSchema does not carry superRefine — merge-then-revalidate in the action.
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), freq: 'weekly' })
    expect(r.success).toBe(true)
  })

  it('accepts a tracking update', () => {
    const r = updateSeriesSchema.safeParse({
      id: crypto.randomUUID(),
      tracked: true,
      weeklyTarget: 2,
    })
    expect(r.success).toBe(true)
  })

  it('rejects an out-of-range weeklyTarget update', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), weeklyTarget: 51 })
    expect(r.success).toBe(false)
  })

  it('accepts a visibility update', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), visibility: 'busy' })
    expect(r.success).toBe(true)
  })

  it('rejects an invalid visibility value', () => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), visibility: 'secret' })
    expect(r.success).toBe(false)
  })

  // #758: the "Uses gear" switch is an edit of an existing series only.
  it.each([true, false])('keeps a usesGear %s update', (usesGear) => {
    const r = updateSeriesSchema.parse({ id: crypto.randomUUID(), usesGear })
    expect(r.usesGear).toBe(usesGear)
  })

  it('leaves usesGear out when it is not sent', () => {
    const r = updateSeriesSchema.parse({ id: crypto.randomUUID(), title: 'Run' })
    expect(r).not.toHaveProperty('usesGear')
  })

  it.each(['yes', 1, null])('rejects a usesGear of %j', (usesGear) => {
    const r = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), usesGear })
    expect(r.success).toBe(false)
  })

  it('is the only series schema that takes usesGear: a new series never sends it', () => {
    expect(createSeriesSchema.parse({ ...base, freq: 'daily', usesGear: true })).not.toHaveProperty(
      'usesGear',
    )
  })
})

describe('deleteSeriesSchema', () => {
  it('accepts the keep mode', () => {
    const r = deleteSeriesSchema.safeParse({ id: crypto.randomUUID(), mode: 'keep' })
    expect(r.success).toBe(true)
  })

  it('accepts the deleteFuture mode', () => {
    const r = deleteSeriesSchema.safeParse({ id: crypto.randomUUID(), mode: 'deleteFuture' })
    expect(r.success).toBe(true)
  })

  it('rejects an unknown mode', () => {
    const r = deleteSeriesSchema.safeParse({ id: crypto.randomUUID(), mode: 'wipe' })
    expect(r.success).toBe(false)
  })

  it('rejects a non-uuid id', () => {
    const r = deleteSeriesSchema.safeParse({ id: 'nope', mode: 'keep' })
    expect(r.success).toBe(false)
  })
})

describe('series schemas — details', () => {
  const details = [
    {
      id: 'c1',
      kind: 'checklist',
      label: 'Bring',
      items: [{ id: 'i1', text: 'ID', done: false }],
      shared: false,
    },
  ]

  it('createSeriesSchema accepts valid details and keeps them', () => {
    const r = createSeriesSchema.safeParse({ ...base, freq: 'daily', details })
    expect(r.success).toBe(true)
    expect(r.success && r.data.details).toEqual(details)
  })

  it('createSeriesSchema rejects an invalid details list', () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', details: [{ id: 'x', kind: 'nope' }] })
        .success,
    ).toBe(false)
  })

  it('updateSeriesSchema takes the ids of the blocks whose Shared changed, a weekday’s own too', () => {
    const update = { id: '11111111-1111-4111-8111-111111111111', details }
    const changed = {
      detailsSharedChanged: ['n1'],
      dayVariantsSharedChanged: [
        { weekday: 1, ids: ['n1'] },
        { weekday: 1, slot: 1, ids: ['n2'] },
      ],
    }
    const r = updateSeriesSchema.safeParse({ ...update, ...changed })
    expect(r.success && r.data).toMatchObject(changed)
    for (const day of [{ weekday: 7, ids: [] }, { weekday: 1 }, { weekday: 1, ids: [''] }]) {
      expect(
        updateSeriesSchema.safeParse({ ...update, dayVariantsSharedChanged: [day] }).success,
      ).toBe(false)
    }
  })

  it('updateSeriesSchema accepts valid details and rejects an invalid list', () => {
    const id = crypto.randomUUID()
    expect(updateSeriesSchema.safeParse({ id, details }).success).toBe(true)
    expect(
      updateSeriesSchema.safeParse({ id, details: [{ id: 'a', kind: 'note', text: '   ' }] })
        .success,
    ).toBe(false)
  })
})

describe('keptFixedOccurrencesSchema (#481)', () => {
  it.each(['edit', 'delete'])('accepts the %s kind', (kind) => {
    const id = crypto.randomUUID()
    expect(keptFixedOccurrencesSchema.safeParse({ id, kind })).toMatchObject({
      success: true,
      data: { id, kind },
    })
  })

  it('requires a known kind, a uuid and no other key', () => {
    const id = crypto.randomUUID()
    for (const input of [
      { id },
      { id, kind: 'wipe' },
      { id: 'nope', kind: 'edit' },
      { id, kind: 'edit', userId: 'user-a' },
    ]) {
      expect(keptFixedOccurrencesSchema.safeParse(input).success).toBe(false)
    }
  })
})

describe('wallClockSlotSchema durationMin (#631)', () => {
  it('takes a slot of up to one day and refuses a longer one', () => {
    expect(wallClockSlotSchema.safeParse({ startMinutes: 0, durationMin: 1440 }).success).toBe(true)
    expect(wallClockSlotSchema.safeParse({ startMinutes: 0, durationMin: 1441 }).success).toBe(
      false,
    )
  })

  it("leaves the rule's own length unbounded above", () => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq: 'daily', durationMin: 1441 }).success,
    ).toBe(true)
    expect(
      updateSeriesSchema.safeParse({ id: crypto.randomUUID(), durationMin: 1441 }).success,
    ).toBe(true)
    const day = {
      title: 'Drag',
      startMinutes: 540,
      weekdays: [1],
      anchorStartAt: '2027-01-04T09:00:00Z',
      until: '2027-01-04T10:00:00Z',
    }
    expect(
      createDaySeriesSchema.safeParse({ ...day, timeZone: 'America/New_York', durationMin: 1441 })
        .success,
    ).toBe(true)
  })
})

// cybond-specs#46: per-weekday variants ride on weekly and daily rules only,
// and a weekly variant names one of the rule's own weekdays.
describe('series schemas — dayVariants', () => {
  const messages = (input: unknown): string[] => {
    const r = createSeriesSchema.safeParse(input)
    return r.success ? [] : r.error.issues.map((issue) => issue.message)
  }

  it('accepts weekly variants on the rule weekdays', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'weekly',
      weekdays: [1, 3],
      dayVariants: [{ weekday: 1 }, { weekday: 3, title: 'Legs', startMinutes: 420 }],
    })
    expect(r.success).toBe(true)
  })

  it('rejects a weekly variant on a day the rule does not run', () => {
    expect(
      messages({ ...base, freq: 'weekly', weekdays: [1, 3], dayVariants: [{ weekday: 2 }] }),
    ).toEqual(['A day variant must be one of the series weekdays'])
  })

  it('accepts daily variants on any weekday', () => {
    const r = createSeriesSchema.safeParse({
      ...base,
      freq: 'daily',
      dayVariants: [{ weekday: 0 }, { weekday: 6, durationMin: 90 }],
    })
    expect(r.success).toBe(true)
  })

  it.each([
    ['monthly', { dayOfMonth: 1 }],
    ['yearly', { month: 1, dayOfMonth: 1 }],
  ])('rejects variants on a %s series', (freq, fields) => {
    expect(messages({ ...base, freq, ...fields, dayVariants: [{ weekday: 1 }] })).toEqual([
      'Only weekly and daily series take day variants',
    ])
  })

  it.each([
    ['daily', {}],
    ['weekly', { weekdays: [1] }],
    ['monthly', { dayOfMonth: 1 }],
    ['yearly', { month: 1, dayOfMonth: 1 }],
  ])('accepts an empty variant list on a %s series', (freq, fields) => {
    expect(
      createSeriesSchema.safeParse({ ...base, freq, ...fields, dayVariants: [] }).success,
    ).toBe(true)
  })

  it('reports only the missing weekdays on a weekly rule with variants but no weekdays', () => {
    expect(messages({ ...base, freq: 'weekly', dayVariants: [{ weekday: 1 }] })).toEqual([
      'Weekly series require weekdays',
    ])
  })

  it('rejects an invalid variant list', () => {
    expect(
      createSeriesSchema.safeParse({
        ...base,
        freq: 'daily',
        dayVariants: [{ weekday: 3 }, { weekday: 1 }],
      }).success,
    ).toBe(false)
  })

  it('takes dayVariants as an optional update field, validated as a list', () => {
    const id = crypto.randomUUID()
    expect(updateSeriesSchema.safeParse({ id, dayVariants: [{ weekday: 2 }] }).success).toBe(true)
    expect(updateSeriesSchema.safeParse({ id, dayVariants: [{ weekday: 9 }] }).success).toBe(false)
    const twice = [{ weekday: 2 }, { weekday: 2 }]
    expect(updateSeriesSchema.safeParse({ id, dayVariants: twice }).success).toBe(false)
  })

  it('takes keepDetails on an update alone: it is an instruction, never stored', () => {
    const id = '00000000-0000-4000-8000-000000000001'
    const kept = { weekday: 1, title: 'Legs', keepDetails: true }
    expect(updateSeriesSchema.safeParse({ id, dayVariants: [kept] }).success).toBe(true)
    const off = { ...kept, keepDetails: false }
    expect(updateSeriesSchema.safeParse({ id, dayVariants: [off] }).success).toBe(false)
    const create = { ...base, freq: 'weekly', weekdays: [1], dayVariants: [kept] }
    expect(createSeriesSchema.safeParse(create).success).toBe(false)
  })
})

// cybond-specs#58: extra times a day ride on weekly and daily rules, on days of
// the rule, and no two times of one day start together.
describe('series schemas: slots', () => {
  const messages = (input: unknown): string[] => {
    const r = createSeriesSchema.safeParse(input)
    return r.success ? [] : r.error.issues.map((issue) => issue.message)
  }
  const evening = { slot: 1, startMinutes: 1080, durationMin: 30 }
  const weekly = { ...base, freq: 'weekly', weekdays: [1, 3] }

  it('takes slots, and a variant that names one, on a weekly and a daily rule', () => {
    const dayVariants = [{ weekday: 1, slot: 1, title: 'Legs' }]
    expect(messages({ ...weekly, slots: [{ ...evening, weekdays: [1] }], dayVariants })).toEqual([])
    expect(messages({ ...base, freq: 'daily', slots: [evening], dayVariants })).toEqual([])
  })

  it('takes slots as an optional update field, validated as a list', () => {
    const id = crypto.randomUUID()
    const parsed = (slots: object[]) =>
      updateSeriesSchema.safeParse({ id, slots, expectedSlots: [] }).success
    expect(parsed([evening])).toBe(true)
    expect(parsed([{ ...evening, slot: 0 }])).toBe(false)
  })

  it.each([
    ['a list', [evening]],
    ['an empty list', []],
  ])('refuses %s of slots sent without the list it was edited from', (_, slots) => {
    const parsed = updateSeriesSchema.safeParse({ id: crypto.randomUUID(), slots })
    expect(parsed.error?.issues.map(({ path }) => path)).toEqual([['expectedSlots']])
  })

  it('takes an update that sends no slots without that list', () => {
    const id = crypto.randomUUID()
    expect(updateSeriesSchema.safeParse({ id, title: 'Renamed' }).success).toBe(true)
  })

  it.each([
    ['monthly', { dayOfMonth: 3 }],
    ['yearly', { month: 2, dayOfMonth: 3 }],
  ])('refuses slots on a %s rule', (freq, fields) => {
    expect(messages({ ...base, freq, ...fields, slots: [evening] })).toEqual([
      'Only weekly and daily series take several times a day',
    ])
    expect(messages({ ...base, freq, ...fields, slots: [] })).toEqual([])
  })

  it('refuses a slot on a day the rule does not run', () => {
    expect(messages({ ...weekly, slots: [{ ...evening, weekdays: [1, 2] }] })).toEqual([
      'A time must be on one of the series weekdays',
    ])
  })

  it('refuses a variant of a slot the series does not have, or that does not run that day', () => {
    const missing = [{ weekday: 1, slot: 2, title: 'Legs' }]
    expect(messages({ ...weekly, slots: [evening], dayVariants: missing })).toEqual([
      'A day variant must be for a time the series has that day',
    ])
    const otherDay = [{ weekday: 3, slot: 1, title: 'Legs' }]
    expect(
      messages({ ...weekly, slots: [{ ...evening, weekdays: [1] }], dayVariants: otherDay }),
    ).toEqual(['A day variant must be for a time the series has that day'])
  })

  it('refuses two times that start together on one day', () => {
    expect(messages({ ...weekly, slots: [{ ...evening, startMinutes: 540 }] })).toEqual([
      SERIES_SLOT_CLASH_ERROR,
    ])
    const dayVariants = [{ weekday: 3, slot: 1, startMinutes: 540 }]
    expect(messages({ ...weekly, slots: [evening], dayVariants })).toEqual([
      SERIES_SLOT_CLASH_ERROR,
    ])
  })
})

describe('series title cap (#423)', () => {
  const at = 'a'.repeat(MAX_TITLE_LENGTH)
  const over = 'a'.repeat(MAX_TITLE_LENGTH + 1)
  const day = {
    ...base,
    weekdays: [1],
    timeZone: 'UTC',
    anchorStartAt: '2026-01-05T09:00:00Z',
    until: '2026-01-05T10:00:00Z',
  }

  it('createSeriesSchema accepts the cap and rejects one past it', () => {
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', title: at }).success).toBe(true)
    expect(createSeriesSchema.safeParse({ ...base, freq: 'daily', title: over }).success).toBe(
      false,
    )
  })

  it('updateSeriesSchema accepts the cap and rejects one past it', () => {
    const id = crypto.randomUUID()
    expect(updateSeriesSchema.safeParse({ id, title: at }).success).toBe(true)
    expect(updateSeriesSchema.safeParse({ id, title: over }).success).toBe(false)
  })

  it('createDaySeriesSchema accepts the cap and rejects one past it', () => {
    expect(createDaySeriesSchema.safeParse({ ...day, title: at }).success).toBe(true)
    expect(createDaySeriesSchema.safeParse({ ...day, title: over }).success).toBe(false)
  })
})

describe('series free-text caps (#869, as the event schema)', () => {
  const fields = [
    ['description', MAX_DESCRIPTION_LENGTH],
    ['location', MAX_LOCATION_LENGTH],
    ['color', MAX_COLOR_LENGTH],
  ] as const

  it.each(fields)(
    'createSeriesSchema takes %s up to its cap and refuses one past it',
    (key, max) => {
      expect(
        createSeriesSchema.safeParse({ ...base, freq: 'daily', [key]: 'a'.repeat(max) }).success,
      ).toBe(true)
      expect(
        createSeriesSchema.safeParse({ ...base, freq: 'daily', [key]: 'a'.repeat(max + 1) })
          .success,
      ).toBe(false)
    },
  )

  it.each(fields)(
    'updateSeriesSchema takes %s up to its cap and refuses one past it',
    (key, max) => {
      const id = crypto.randomUUID()
      expect(updateSeriesSchema.safeParse({ id, [key]: 'a'.repeat(max) }).success).toBe(true)
      expect(updateSeriesSchema.safeParse({ id, [key]: 'a'.repeat(max + 1) }).success).toBe(false)
    },
  )

  it.each(fields)('%s stays clearable with null', (key) => {
    expect(updateSeriesSchema.safeParse({ id: crypto.randomUUID(), [key]: null }).success).toBe(
      true,
    )
  })
})
