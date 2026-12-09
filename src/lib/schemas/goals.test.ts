import { describe, expect, it } from 'vitest'
import { AGGREGATIONS, MEASURE_DIMENSIONS, TARGET_KINDS, TARGET_WINDOWS, goals } from '@/db/schema'
import {
  GOAL_AGGREGATIONS,
  GOAL_KINDS,
  GOAL_MEASURE_DIMENSIONS,
  GOAL_TARGET_KINDS,
  GOAL_TARGET_WINDOWS,
  MAX_TEMPLATE_KEYS,
  TEMPLATE_KEYS,
  MEASURE_KEYS,
  TARGET_DATE_ERROR,
  SLICE_1_TARGET_KINDS,
  BACKFILL_ERROR,
  FUTURE_ENTRY_ERROR,
  MAX_ACTIVE_GOALS,
  MAX_BACKFILL_DAYS,
  MAX_CHECK_IN_MEASURES,
  MAX_ENTRIES_READ,
  MAX_ENTRY_NOTE,
  MAX_LINKS_PER_GOAL,
  MAX_MEASURE_VALUE,
  MAX_MEASURES,
  MAX_TARGETS_PER_GOAL,
  START_BACKFILL_ERROR,
  CHECKPOINT_EARLY_ERROR,
  CHECKPOINT_LATE_ERROR,
  canonicalEntryValue,
  changeEndError,
  checkpointDateError,
  checkpointsError,
  createGoalSchema,
  deleteMeasureEntrySchema,
  editedTargetDateError,
  entryDateError,
  goalIdSchema,
  isAchievementKind,
  archiveGoalSchema,
  linkSeriesSchema,
  logCheckInMeasuresSchema,
  logMeasureEntrySchema,
  setGoalDoneEventSchema,
  targetDateError,
  targetStartError,
  unlinkSeriesSchema,
  updateGoalSchema,
  updateMeasureEntrySchema,
} from './goals'

const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'

const RUN = { id: MEASURE_ID, name: 'Run distance', dimension: 'distance' } as const
const WEEKLY = {
  measureId: MEASURE_ID,
  label: 'Weekly running distance',
  kind: 'above',
  window: 'week',
  aggregation: 'sum',
  value: 30,
} as const

function goal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { title: 'Run every week', measures: [RUN], targets: [WEEKLY], ...overrides }
}

function target(overrides: Record<string, unknown>): Record<string, unknown> {
  return goal({ targets: [{ ...WEEKLY, ...overrides }] })
}

const ok = (input: unknown): boolean => createGoalSchema.safeParse(input).success

describe('caps', () => {
  it('match the design table', () => {
    expect([
      MAX_ACTIVE_GOALS,
      MAX_TARGETS_PER_GOAL,
      MAX_MEASURES,
      MAX_LINKS_PER_GOAL,
      MAX_MEASURE_VALUE,
      MAX_BACKFILL_DAYS,
      MAX_ENTRY_NOTE,
      MAX_ENTRIES_READ,
    ]).toEqual([30, 12, 60, 10, 1e6, 365, 200, 5000])
  })
})

describe('enum mirrors', () => {
  it('match the database tuples (slice 1 minus checkpoint)', () => {
    expect(GOAL_MEASURE_DIMENSIONS).toEqual(MEASURE_DIMENSIONS)
    expect(GOAL_TARGET_WINDOWS).toEqual(TARGET_WINDOWS)
    expect(GOAL_AGGREGATIONS).toEqual(AGGREGATIONS)
    expect(SLICE_1_TARGET_KINDS).toEqual(TARGET_KINDS.filter((kind) => kind !== 'checkpoint'))
    expect(GOAL_TARGET_KINDS).toEqual(TARGET_KINDS)
    expect(GOAL_KINDS).toEqual(goals.kind.enumValues)
  })

  it('names the four template measure keys (design §4.1)', () => {
    expect(MEASURE_KEYS).toEqual(['body_weight', 'run_distance', 'sleep', 'pages_read'])
  })
})

describe('createGoalSchema', () => {
  it('accepts an ongoing goal with a new measure and a target that references it', () => {
    const parsed = createGoalSchema.parse(goal())
    expect(parsed.kind).toBe('ongoing')
    expect(parsed.targets[0]?.measureId).toBe(MEASURE_ID)
  })

  it('accepts a target on an existing measure with no new measures', () => {
    expect(ok(goal({ measures: [], targets: [{ ...WEEKLY, measureId: OTHER_ID }] }))).toBe(true)
  })

  it('trims the title and refuses a blank or over-long one', () => {
    expect(createGoalSchema.parse(goal({ title: '  Run  ' })).title).toBe('Run')
    expect(ok(goal({ title: '   ' }))).toBe(false)
    expect(ok(goal({ title: 'x'.repeat(81) }))).toBe(false)
  })

  it.each([['userId'], ['id'], ['shareLevel']])('rejects an extra %s key (strict)', (key) => {
    expect(ok(goal({ [key]: 'x' }))).toBe(false)
  })

  it('rejects an extra key on a target or a measure', () => {
    expect(ok(target({ userId: 'u' }))).toBe(false)
    expect(ok(goal({ measures: [{ ...RUN, userId: 'u' }] }))).toBe(false)
  })

  describe('milestone goals', () => {
    const CHECKPOINT = {
      kind: 'checkpoint',
      window: 'entry',
      aggregation: 'max',
      comparator: 'gte',
      value: 10,
      dueOn: '2027-01-31',
    }
    const milestone = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      goal({ kind: 'milestone', targetDate: '2027-04-04', ...overrides })
    const checkpoint = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      milestone({ targets: [{ ...WEEKLY, ...CHECKPOINT, ...overrides }] })

    it('accept a target date, and keep it on the parsed goal', () => {
      const parsed = createGoalSchema.parse(milestone())
      expect(parsed.kind).toBe('milestone')
      expect(parsed.targetDate).toBe('2027-04-04')
    })

    it('need a target date, which an ongoing goal never has', () => {
      expect(ok(goal({ kind: 'milestone' }))).toBe(false)
      expect(ok(milestone({ targetDate: '2027-02-30' }))).toBe(false)
      expect(ok(goal({ targetDate: '2027-04-04' }))).toBe(false)
      expect(ok(goal({ kind: 'ongoing', targetDate: '2027-04-04' }))).toBe(false)
      expect(ok(goal({ kind: 'someday' }))).toBe(false)
    })

    it('take checkpoint targets, which an ongoing goal refuses', () => {
      expect(ok(checkpoint())).toBe(true)
      expect(ok(target(CHECKPOINT))).toBe(false)
    })

    it('need a due date and a comparator on a checkpoint', () => {
      expect(ok(checkpoint({ dueOn: undefined }))).toBe(false)
      expect(ok(checkpoint({ comparator: undefined }))).toBe(false)
      expect(ok(checkpoint({ comparator: 'lte', window: 'week', aggregation: 'sum' }))).toBe(true)
    })

    it('keep the dated-target rules on a checkpoint', () => {
      expect(ok(checkpoint({ baseline: 6 }))).toBe(true)
      expect(ok(checkpoint({ startsOn: '2027-01-31' }))).toBe(false)
      expect(ok(checkpoint({ valueHi: 12 }))).toBe(false)
      expect(ok(checkpoint({ value: -1 }))).toBe(false)
    })

    it('still take the ongoing target kinds, and stay strict', () => {
      expect(ok(milestone())).toBe(true)
      expect(ok(milestone({ userId: 'u' }))).toBe(false)
      expect(ok(milestone({ doneEventId: MEASURE_ID }))).toBe(false)
    })
  })

  describe('template provenance and keyed measures', () => {
    it('defaults templateKeys to none and keeps the ones sent', () => {
      expect(createGoalSchema.parse(goal()).templateKeys).toEqual([])
      const parsed = createGoalSchema.parse(goal({ templateKeys: ['marathon', 'lose_weight'] }))
      expect(parsed.templateKeys).toEqual(['marathon', 'lose_weight'])
    })

    it('takes only the real template keys, each once, up to the cap', () => {
      expect(ok(goal({ templateKeys: [...TEMPLATE_KEYS] }))).toBe(true)
      expect(TEMPLATE_KEYS.length).toBeLessThanOrEqual(MAX_TEMPLATE_KEYS)
      expect(ok(goal({ templateKeys: ['Marathon!'] }))).toBe(false)
      expect(ok(goal({ templateKeys: [''] }))).toBe(false)
      expect(ok(goal({ templateKeys: ['couch_to_5k'] }))).toBe(false)
      expect(ok(goal({ templateKeys: ['marathon', 'marathon'] }))).toBe(false)
      expect(ok(goal({ templateKeys: 'marathon' }))).toBe(false)
      const many = Array.from({ length: MAX_TEMPLATE_KEYS + 1 }, () => 'marathon')
      const issues = createGoalSchema.safeParse(goal({ templateKeys: many })).error?.issues ?? []
      expect(issues.map((i) => i.code)).toContain('too_big')
    })

    it('takes a new measure carrying one of the template measure keys', () => {
      const parsed = createGoalSchema.parse(goal({ measures: [{ ...RUN, key: 'run_distance' }] }))
      expect(parsed.measures[0]?.key).toBe('run_distance')
      expect(createGoalSchema.parse(goal()).measures[0]?.key).toBeUndefined()
      expect(ok(goal({ measures: [{ ...RUN, key: 'steps' }] }))).toBe(false)
    })

    it('refuses two new measures with the same key', () => {
      const other = { id: OTHER_ID, name: 'Long run', dimension: 'distance', key: 'run_distance' }
      const targets = [WEEKLY, { ...WEEKLY, measureId: OTHER_ID }]
      expect(ok(goal({ measures: [{ ...RUN, key: 'run_distance' }, other], targets }))).toBe(false)
      expect(
        ok(
          goal({
            measures: [
              { ...RUN, key: 'run_distance' },
              { ...other, key: 'sleep' },
            ],
            targets,
          }),
        ),
      ).toBe(true)
    })
  })

  it('needs 1 to MAX_TARGETS_PER_GOAL targets', () => {
    expect(ok(goal({ targets: [] }))).toBe(false)
    const many = Array.from({ length: MAX_TARGETS_PER_GOAL + 1 }, () => WEEKLY)
    expect(ok(goal({ targets: many }))).toBe(false)
    expect(ok(goal({ targets: many.slice(1) }))).toBe(true)
  })

  it('refuses a target whose measure is neither new nor a uuid', () => {
    expect(ok(target({ measureId: 'body_weight' }))).toBe(false)
  })

  it('refuses a new measure no target uses, and duplicate new measure ids or names', () => {
    const unused = { id: OTHER_ID, name: 'Sleep', dimension: 'duration' }
    expect(ok(goal({ measures: [RUN, unused] }))).toBe(false)
    expect(ok(goal({ measures: [RUN, RUN] }))).toBe(false)
    const sameName = { ...unused, name: 'RUN DISTANCE' }
    expect(
      ok(
        goal({ measures: [RUN, sameName], targets: [WEEKLY, { ...WEEKLY, measureId: OTHER_ID }] }),
      ),
    ).toBe(false)
  })

  it('needs a free unit exactly when the dimension is free', () => {
    const pages = { id: MEASURE_ID, name: 'Pages read', dimension: 'free', freeUnit: 'pages' }
    expect(ok(goal({ measures: [pages] }))).toBe(true)
    expect(ok(goal({ measures: [{ ...pages, freeUnit: undefined }] }))).toBe(false)
    expect(ok(goal({ measures: [{ ...RUN, freeUnit: 'km' }] }))).toBe(false)
    expect(ok(goal({ measures: [{ ...pages, freeUnit: 'x'.repeat(17) }] }))).toBe(false)
  })

  it('caps a measure name at 60 characters', () => {
    expect(ok(goal({ measures: [{ ...RUN, name: 'x'.repeat(61) }] }))).toBe(false)
  })

  it.each([[-1], [MAX_MEASURE_VALUE], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'refuses a threshold of %s',
    (value) => {
      expect(ok(target({ value }))).toBe(false)
    },
  )

  it('needs a comparator on reach and nowhere else', () => {
    const reach = { kind: 'reach', window: 'entry', aggregation: 'max', value: 32 }
    expect(ok(target({ ...reach, comparator: 'gte' }))).toBe(true)
    expect(ok(target(reach))).toBe(false)
    expect(ok(target({ comparator: 'gte' }))).toBe(false)
  })

  it('needs valueHi above value on range and nowhere else', () => {
    const range = { kind: 'range', aggregation: 'avg', value: 70 }
    expect(ok(target({ ...range, valueHi: 74 }))).toBe(true)
    expect(ok(target(range))).toBe(false)
    expect(ok(target({ ...range, valueHi: 70 }))).toBe(false)
    expect(ok(target({ ...range, valueHi: MAX_MEASURE_VALUE }))).toBe(false)
    expect(ok(target({ valueHi: 40 }))).toBe(false)
  })

  describe('change targets', () => {
    const lose = { kind: 'change', window: 'entry', aggregation: 'latest', value: -5 }

    it('accept a signed delta with a baseline', () => {
      expect(ok(target({ ...lose, baseline: 82 }))).toBe(true)
      expect(ok(target({ ...lose, value: 5, baseline: 82 }))).toBe(true)
    })

    it('require a baseline and a non-zero delta', () => {
      expect(ok(target(lose))).toBe(false)
      expect(ok(target({ ...lose, value: 0, baseline: 82 }))).toBe(false)
    })

    it('require baseline + value to stay in range', () => {
      expect(ok(target({ ...lose, value: -83, baseline: 82 }))).toBe(false)
      expect(ok(target({ ...lose, value: -82, baseline: 82 }))).toBe(true)
      expect(ok(target({ ...lose, value: MAX_MEASURE_VALUE - 1, baseline: 1 }))).toBe(false)
      expect(ok(target({ ...lose, value: -MAX_MEASURE_VALUE, baseline: 82 }))).toBe(false)
    })
  })

  it('allows a baseline on reach and refuses it on maintain kinds', () => {
    const reach = { kind: 'reach', window: 'entry', aggregation: 'max', comparator: 'gte' }
    expect(ok(target({ ...reach, value: 32, baseline: 6 }))).toBe(true)
    expect(ok(target({ baseline: 6 }))).toBe(false)
    expect(ok(target({ ...reach, value: 32, baseline: -1 }))).toBe(false)
  })

  it('allows dueOn only on achievement kinds, after startsOn', () => {
    const reach = { kind: 'reach', window: 'entry', aggregation: 'max', comparator: 'gte' }
    expect(ok(target({ ...reach, value: 32, startsOn: '2027-01-04', dueOn: '2027-04-04' }))).toBe(
      true,
    )
    expect(ok(target({ ...reach, value: 32, startsOn: '2027-04-04', dueOn: '2027-04-04' }))).toBe(
      false,
    )
    expect(ok(target({ dueOn: '2027-04-04' }))).toBe(false)
    expect(ok(target({ startsOn: '2027-01-04' }))).toBe(true)
    expect(ok(target({ startsOn: '2027-02-30' }))).toBe(false)
  })

  it('needs latest on an entry-window maintain target', () => {
    expect(ok(target({ window: 'entry', aggregation: 'sum' }))).toBe(false)
    expect(ok(target({ window: 'entry', aggregation: 'latest' }))).toBe(true)
  })

  it('caps the label at 60 characters and refuses a blank one', () => {
    expect(ok(target({ label: 'x'.repeat(61) }))).toBe(false)
    expect(ok(target({ label: ' ' }))).toBe(false)
  })
})

describe('updateGoalSchema', () => {
  it('is the create shape plus the goal id', () => {
    expect(updateGoalSchema.parse({ ...goal(), id: GOAL_ID }).id).toBe(GOAL_ID)
    expect(updateGoalSchema.safeParse(goal()).success).toBe(false)
    expect(updateGoalSchema.safeParse({ ...goal(), id: 'nope' }).success).toBe(false)
  })

  it('keeps the create refinements', () => {
    expect(updateGoalSchema.safeParse({ ...goal({ targets: [] }), id: GOAL_ID }).success).toBe(
      false,
    )
  })

  it('rejects a userId key', () => {
    expect(updateGoalSchema.safeParse({ ...goal(), id: GOAL_ID, userId: 'u' }).success).toBe(false)
  })

  it('takes a milestone with its target date and checkpoints', () => {
    const input = {
      ...goal({ kind: 'milestone', targetDate: '2027-04-04' }),
      id: GOAL_ID,
    }
    expect(updateGoalSchema.parse(input)).toMatchObject({
      kind: 'milestone',
      targetDate: '2027-04-04',
    })
    expect(updateGoalSchema.safeParse({ ...input, targetDate: undefined }).success).toBe(false)
  })

  it('leaves templateKeys unset unless sent, so an edit keeps the provenance', () => {
    expect(updateGoalSchema.parse({ ...goal(), id: GOAL_ID }).templateKeys).toBeUndefined()
    expect(
      updateGoalSchema.parse({ ...goal(), id: GOAL_ID, templateKeys: ['marathon'] }).templateKeys,
    ).toEqual(['marathon'])
  })
})

describe('updateGoalSchema target ids', () => {
  const update = (targets: readonly unknown[]): boolean =>
    updateGoalSchema.safeParse({ ...goal({ targets }), id: GOAL_ID }).success

  it('takes the id of the stored target a sent one edits, and keeps it', () => {
    const parsed = updateGoalSchema.parse({
      ...goal({ targets: [{ ...WEEKLY, id: OTHER_ID }, WEEKLY] }),
      id: GOAL_ID,
    })
    expect(parsed.targets.map((t) => t.id)).toEqual([OTHER_ID, undefined])
    expect(update([{ ...WEEKLY, id: 'nope' }])).toBe(false)
  })

  it('names each stored target once', () => {
    expect(
      update([
        { ...WEEKLY, id: OTHER_ID },
        { ...WEEKLY, id: OTHER_ID },
      ]),
    ).toBe(false)
    expect(
      update([
        { ...WEEKLY, id: OTHER_ID },
        { ...WEEKLY, id: GOAL_ID },
      ]),
    ).toBe(true)
  })

  it('keeps every target refinement', () => {
    expect(update([{ ...WEEKLY, id: OTHER_ID, comparator: 'gte' }])).toBe(false)
    expect(update([{ ...WEEKLY, id: OTHER_ID, userId: 'u' }])).toBe(false)
  })

  it('is refused on a new goal, whose targets have no stored row', () => {
    expect(
      createGoalSchema.safeParse(goal({ targets: [{ ...WEEKLY, id: OTHER_ID }] })).success,
    ).toBe(false)
  })
})

describe('changeEndError', () => {
  it('needs the value a change target ends at to be a storable one', () => {
    expect(changeEndError(-5, 82)).toBeNull()
    expect(changeEndError(-82, 82)).toBeNull()
    expect(changeEndError(-83, 82)).toBe('The target value is out of range')
    expect(changeEndError(MAX_MEASURE_VALUE - 82, 82)).toBe('The target value is out of range')
  })
})

describe('editedTargetDateError', () => {
  const ERROR = 'The target date must be after the goal starts'
  const goal = { startedOn: '2026-11-01', targetDate: '2026-12-01' }

  it('saves the date a goal already has, even once it has passed', () => {
    expect(editedTargetDateError('2026-12-01', goal, '2026-12-07')).toBeNull()
    // An ongoing goal staying ongoing has no date to judge.
    expect(editedTargetDateError(undefined, { ...goal, targetDate: null }, '2026-12-07')).toBeNull()
  })

  it('needs a changed date to be after today', () => {
    expect(editedTargetDateError('2026-12-05', goal, '2026-12-07')).toBe(ERROR)
    expect(editedTargetDateError('2026-12-07', goal, '2026-12-07')).toBe(ERROR)
    expect(editedTargetDateError('2026-12-08', goal, '2026-12-07')).toBeNull()
  })

  it('needs it after the goal’s own start when that is ahead of today', () => {
    const ahead = { startedOn: '2026-12-09', targetDate: null }
    expect(editedTargetDateError('2026-12-09', ahead, '2026-12-07')).toBe(ERROR)
    expect(editedTargetDateError('2026-12-10', ahead, '2026-12-07')).toBeNull()
  })
})

describe('isAchievementKind', () => {
  it('is true for the kinds that can carry a baseline and a due date', () => {
    expect(GOAL_TARGET_KINDS.filter(isAchievementKind)).toEqual(['reach', 'change', 'checkpoint'])
  })
})

describe('setGoalDoneEventSchema', () => {
  it('takes a goal id and an event id or null, strictly', () => {
    const ok2 = (input: unknown): boolean => setGoalDoneEventSchema.safeParse(input).success
    expect(ok2({ goalId: GOAL_ID, eventId: OTHER_ID })).toBe(true)
    expect(ok2({ goalId: GOAL_ID, eventId: null })).toBe(true)
    expect(ok2({ goalId: GOAL_ID })).toBe(false)
    expect(ok2({ goalId: 'nope', eventId: null })).toBe(false)
    expect(ok2({ goalId: GOAL_ID, eventId: 'nope' })).toBe(false)
    expect(ok2({ goalId: GOAL_ID, eventId: null, userId: 'u' })).toBe(false)
  })
})

describe('targetDateError', () => {
  it('needs a milestone date after the day it is compared with', () => {
    expect(targetDateError('2027-04-04', '2027-04-03')).toBeNull()
    expect(targetDateError('2027-04-04', '2027-04-04')).toBe(TARGET_DATE_ERROR)
    expect(targetDateError('2027-04-03', '2027-04-04')).toBe(TARGET_DATE_ERROR)
    expect(targetDateError(undefined, '2027-04-04')).toBeNull()
  })
})

describe('checkpointDateError', () => {
  const GOAL = { startedOn: '2026-06-01', targetDate: '2027-04-04' }

  it('takes a date from the goal’s start to its target date, both ends included', () => {
    expect(checkpointDateError('2026-06-01', GOAL)).toBeNull()
    expect(checkpointDateError('2027-04-04', GOAL)).toBeNull()
    expect(checkpointDateError('2026-05-31', GOAL)).toBe(CHECKPOINT_EARLY_ERROR)
    expect(checkpointDateError('2027-04-05', GOAL)).toBe(CHECKPOINT_LATE_ERROR)
  })

  it('judges only the start while the goal has no target date yet', () => {
    expect(checkpointDateError('2030-01-01', { ...GOAL, targetDate: null })).toBeNull()
    expect(checkpointDateError('2030-01-01', { startedOn: '2026-06-01' })).toBeNull()
    expect(checkpointDateError('2026-01-01', { ...GOAL, targetDate: null })).toBe(
      CHECKPOINT_EARLY_ERROR,
    )
  })

  it('names the first checkpoint out of the goal, and no other kind of target', () => {
    const reach = { kind: 'reach', dueOn: '2030-01-01' } as const
    const inside = { kind: 'checkpoint', dueOn: '2026-12-01' } as const
    expect(checkpointsError([reach, inside], GOAL)).toBeNull()
    expect(checkpointsError([inside, { kind: 'checkpoint', dueOn: '2027-04-05' }], GOAL)).toBe(
      CHECKPOINT_LATE_ERROR,
    )
    expect(checkpointsError([{ kind: 'checkpoint' }], GOAL)).toBeNull()
  })
})

describe('id-only and archive schemas', () => {
  it('accept a uuid and nothing else', () => {
    expect(goalIdSchema.safeParse({ id: GOAL_ID }).success).toBe(true)
    expect(goalIdSchema.safeParse({ id: GOAL_ID, userId: 'u' }).success).toBe(false)
    expect(deleteMeasureEntrySchema.safeParse({ id: 'x' }).success).toBe(false)
    expect(archiveGoalSchema.safeParse({ id: GOAL_ID, archived: true }).success).toBe(true)
    expect(archiveGoalSchema.safeParse({ id: GOAL_ID }).success).toBe(false)
  })
})

describe('link schemas', () => {
  const SERIES_ID = '44444444-4444-4444-8444-444444444444'
  const link = { goalId: GOAL_ID, seriesId: SERIES_ID }

  it('link a series with or without a prompt measure', () => {
    expect(linkSeriesSchema.parse(link)).toEqual(link)
    expect(linkSeriesSchema.parse({ ...link, promptMeasureId: MEASURE_ID })).toEqual({
      ...link,
      promptMeasureId: MEASURE_ID,
    })
  })

  it('refuse a userId key, a missing id and a non-uuid measure', () => {
    expect(linkSeriesSchema.safeParse({ ...link, userId: 'u' }).success).toBe(false)
    expect(linkSeriesSchema.safeParse({ goalId: GOAL_ID }).success).toBe(false)
    expect(linkSeriesSchema.safeParse({ ...link, promptMeasureId: 'm' }).success).toBe(false)
  })

  it('unlink by the pair only', () => {
    expect(unlinkSeriesSchema.parse(link)).toEqual(link)
    expect(unlinkSeriesSchema.safeParse({ ...link, userId: 'u' }).success).toBe(false)
    expect(unlinkSeriesSchema.safeParse({ ...link, promptMeasureId: MEASURE_ID }).success).toBe(
      false,
    )
  })
})

describe('logCheckInMeasuresSchema', () => {
  const EVENT_ID = '55555555-5555-4555-8555-555555555555'
  const run = { measureId: MEASURE_ID, value: 8, unit: 'km' }
  const pages = { measureId: OTHER_ID, value: 30 }
  const parses = (input: unknown): boolean => logCheckInMeasuresSchema.safeParse(input).success

  it('accepts one value per measure, the unit optional', () => {
    const input = { eventId: EVENT_ID, entries: [run, pages] }
    expect(logCheckInMeasuresSchema.parse(input)).toEqual(input)
  })

  it('caps the entries at one per active goal', () => {
    expect(MAX_CHECK_IN_MEASURES).toBe(MAX_ACTIVE_GOALS)
  })

  it('refuses a userId, a date, a source or a note: the server stamps them', () => {
    const entries = [run]
    expect(parses({ eventId: EVENT_ID, entries, userId: 'u' })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, date: '2027-02-14' }] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, source: 'check_in' }] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, note: 'easy' }] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, userId: 'u' }] })).toBe(false)
  })

  it('refuses no entries, too many, a repeated measure and a bad value or id', () => {
    expect(parses({ eventId: EVENT_ID, entries: [] })).toBe(false)
    const many = Array.from({ length: MAX_CHECK_IN_MEASURES + 1 }, (_, i) => ({
      measureId: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
      value: 1,
    }))
    expect(parses({ eventId: EVENT_ID, entries: many })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: many.slice(1) })).toBe(true)
    expect(parses({ eventId: EVENT_ID, entries: [run, { ...run, value: 9 }] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, value: -1 }] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, value: MAX_MEASURE_VALUE }] })).toBe(
      false,
    )
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, unit: 'st' }] })).toBe(false)
    expect(parses({ eventId: 'e', entries: [run] })).toBe(false)
    expect(parses({ eventId: EVENT_ID, entries: [{ ...run, measureId: 'm' }] })).toBe(false)
  })
})

describe('logMeasureEntrySchema', () => {
  const entry = { measureId: MEASURE_ID, value: 79.4, unit: 'kg', date: '2027-02-14' }
  const parses = (input: unknown): boolean => logMeasureEntrySchema.safeParse(input).success

  it('accepts an entry and defaults the source to manual', () => {
    expect(logMeasureEntrySchema.parse(entry).source).toBe('manual')
    expect(logMeasureEntrySchema.parse({ ...entry, source: 'cy' }).source).toBe('cy')
  })

  it('refuses a check_in source, a userId key and an unknown unit', () => {
    expect(parses({ ...entry, source: 'check_in' })).toBe(false)
    expect(parses({ ...entry, userId: 'u' })).toBe(false)
    expect(parses({ ...entry, unit: 'st' })).toBe(false)
  })

  it.each([[-0.1], [MAX_MEASURE_VALUE], [Number.NaN], [Number.NEGATIVE_INFINITY]])(
    'refuses a value of %s',
    (value) => {
      expect(parses({ ...entry, value })).toBe(false)
    },
  )

  it('trims the note, caps it, and drops a blank one', () => {
    expect(logMeasureEntrySchema.parse({ ...entry, note: ' felt good ' }).note).toBe('felt good')
    expect(logMeasureEntrySchema.parse({ ...entry, note: '  ' }).note).toBeUndefined()
    expect(parses({ ...entry, note: 'x'.repeat(MAX_ENTRY_NOTE + 1) })).toBe(false)
  })

  it('needs a real calendar date', () => {
    expect(parses({ ...entry, date: '2027-02-30' })).toBe(false)
  })
})

describe('updateMeasureEntrySchema', () => {
  const ENTRY_ID = '44444444-4444-4444-8444-444444444444'
  const edit = { id: ENTRY_ID, value: 18, unit: 'km', date: '2027-02-16' }
  const parses = (input: unknown): boolean => updateMeasureEntrySchema.safeParse(input).success

  it('accepts an entry id with a value and date, and an optional measure id', () => {
    expect(updateMeasureEntrySchema.parse(edit)).toEqual(edit)
    expect(parses({ ...edit, measureId: MEASURE_ID })).toBe(true)
    expect(parses({ id: ENTRY_ID, value: 3, date: '2027-02-16' })).toBe(true)
  })

  it('refuses a userId key, a source key, a missing id and a non-uuid one', () => {
    expect(parses({ ...edit, userId: 'u' })).toBe(false)
    expect(parses({ ...edit, source: 'cy' })).toBe(false)
    expect(parses({ value: 18, unit: 'km', date: '2027-02-16' })).toBe(false)
    expect(parses({ ...edit, id: 'entry-1' })).toBe(false)
    expect(parses({ ...edit, measureId: 'm' })).toBe(false)
  })

  it.each([[-0.1], [MAX_MEASURE_VALUE], [Number.NaN]])('refuses a value of %s', (value) => {
    expect(parses({ ...edit, value })).toBe(false)
  })

  it('trims the note, caps it, drops a blank one and needs a real date', () => {
    expect(updateMeasureEntrySchema.parse({ ...edit, note: ' easy ' }).note).toBe('easy')
    expect(updateMeasureEntrySchema.parse({ ...edit, note: ' ' }).note).toBeUndefined()
    expect(parses({ ...edit, note: 'x'.repeat(MAX_ENTRY_NOTE + 1) })).toBe(false)
    expect(parses({ ...edit, date: '2027-02-30' })).toBe(false)
    expect(parses({ ...edit, unit: 'st' })).toBe(false)
  })
})

describe('entryDateError', () => {
  const today = '2026-12-07'
  it('accepts today and the oldest backfill day', () => {
    expect(entryDateError(today, today)).toBeNull()
    expect(entryDateError('2025-12-07', today)).toBeNull()
  })
  it('refuses a future day and one past the window', () => {
    expect(entryDateError('2026-12-08', today)).toBe(FUTURE_ENTRY_ERROR)
    expect(entryDateError('2025-12-06', today)).toBe(BACKFILL_ERROR)
  })
})

describe('targetStartError', () => {
  const today = '2026-12-07'
  const starting = (startsOn?: string): { startsOn?: string } =>
    startsOn === undefined ? {} : { startsOn }
  it('accepts no start, a future start and the oldest backfill day', () => {
    expect(targetStartError([starting(), starting('2027-03-01')], today)).toBeNull()
    expect(targetStartError([starting('2025-12-07')], today)).toBeNull()
  })
  it('refuses any target starting further back than the backfill window', () => {
    expect(targetStartError([starting(), starting('2025-12-06')], today)).toBe(START_BACKFILL_ERROR)
    expect(START_BACKFILL_ERROR).toBe(
      `A target can start at most ${MAX_BACKFILL_DAYS} days before today`,
    )
  })
})

describe('canonicalEntryValue', () => {
  it('converts mass and distance from the named unit', () => {
    expect(canonicalEntryValue('mass', 165, 'lb')).toEqual({ value: 165 * 0.45359237 })
    expect(canonicalEntryValue('mass', 79.4, 'kg')).toEqual({ value: 79.4 })
    expect(canonicalEntryValue('distance', 20, 'mi')).toEqual({ value: 20 * 1.609344 })
    expect(canonicalEntryValue('distance', 8, 'km')).toEqual({ value: 8 })
  })

  it('needs a unit of the right dimension for mass and distance', () => {
    expect(canonicalEntryValue('mass', 80, undefined)).toHaveProperty('error')
    expect(canonicalEntryValue('mass', 80, 'km')).toHaveProperty('error')
    expect(canonicalEntryValue('distance', 8, 'lb')).toHaveProperty('error')
  })

  it('forbids a unit on every other dimension', () => {
    for (const dimension of ['duration', 'count', 'free', 'done'] as const) {
      expect(canonicalEntryValue(dimension, 1, 'kg')).toHaveProperty('error')
    }
    expect(canonicalEntryValue('duration', 420, undefined)).toEqual({ value: 420 })
    expect(canonicalEntryValue('free', 12.5, undefined)).toEqual({ value: 12.5 })
  })

  it('needs a whole count and a 0 or 1 done value', () => {
    expect(canonicalEntryValue('count', 3, undefined)).toEqual({ value: 3 })
    expect(canonicalEntryValue('count', 2.5, undefined)).toHaveProperty('error')
    expect(canonicalEntryValue('done', 1, undefined)).toEqual({ value: 1 })
    expect(canonicalEntryValue('done', 2, undefined)).toHaveProperty('error')
  })

  it('refuses a value that converts past the cap', () => {
    expect(canonicalEntryValue('distance', 999_999, 'mi')).toHaveProperty('error')
  })
})
