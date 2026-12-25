import { describe, expect, it } from 'vitest'
import { MAX_GOAL_TITLE, MAX_TARGET_LABEL, MEASURE_KEYS } from '@/lib/schemas/goals'
import {
  DEFAULT_HABIT_DURATION_MIN,
  DEFAULT_HABIT_START_MINUTES,
  EVENING_HABIT_START_MINUTES,
  GOAL_TEMPLATES,
  TEMPLATES_BY_KEY,
  TEMPLATE_KEYS,
  TEMPLATE_MEASURES,
  type TemplateNumber,
} from './templates'

const HAS_DIGIT = /\d/
const MINUTES_PER_DAY = 1440

function paramRefs(values: readonly (TemplateNumber | undefined)[]): string[] {
  return values.flatMap((v) => (typeof v === 'object' ? [v.param] : []))
}

describe('goal templates', () => {
  it('lists the eight templates in key order, each under its own key', () => {
    expect(TEMPLATE_KEYS).toEqual([
      'lose_weight',
      'weight_range',
      'weekly_running',
      'marathon',
      'half_marathon',
      'ten_k',
      'sleep_floor',
      'weekly_reading',
    ])
    expect(GOAL_TEMPLATES.map((t) => t.key)).toEqual([...TEMPLATE_KEYS])
    for (const key of TEMPLATE_KEYS) expect(TEMPLATES_BY_KEY[key].key).toBe(key)
  })

  it('has one measure spec per measure key; only the free one names a unit', () => {
    expect(Object.keys(TEMPLATE_MEASURES)).toEqual([...MEASURE_KEYS])
    for (const key of MEASURE_KEYS) {
      const spec = TEMPLATE_MEASURES[key]
      expect(spec.key).toBe(key)
      expect(spec.dimension === 'free').toBe(spec.freeUnit !== undefined)
    }
    expect(TEMPLATE_MEASURES.pages_read.freeUnit).toBe('pages')
  })

  it('names each template for the menu without a unit or a placeholder', () => {
    expect(GOAL_TEMPLATES.map((t) => t.label)).toEqual([
      'Lose weight',
      'Keep weight in a range',
      'Run every week',
      'Marathon',
      'Half marathon',
      '10k',
      'Sleep enough',
      'Read every week',
    ])
  })

  it('keeps numbers out of titles (they are shared as written) and labels within the caps', () => {
    for (const template of GOAL_TEMPLATES) {
      // The 10k is named for its distance, not for a personal number.
      if (template.key !== 'ten_k') expect(template.title).not.toMatch(HAS_DIGIT)
      expect(template.title.length).toBeLessThanOrEqual(MAX_GOAL_TITLE)
      for (const target of template.targets) {
        expect(target.label).not.toMatch(HAS_DIGIT)
        expect(target.label.length).toBeLessThanOrEqual(MAX_TARGET_LABEL)
      }
    }
  })

  it('every target reads a measure its template lists, and every param ref is declared', () => {
    for (const template of GOAL_TEMPLATES) {
      const measures = template.measures.map((m) => m.key)
      const params = template.params.map((p) => p.key)
      expect(template.targets.length).toBeGreaterThan(0)
      for (const target of template.targets) {
        expect(measures).toContain(target.measure)
        for (const ref of paramRefs([target.value, target.valueHi])) expect(params).toContain(ref)
      }
      for (const param of template.params) {
        expect(param.defaultValue).toBeGreaterThanOrEqual(param.min)
        expect(param.defaultValue).toBeLessThanOrEqual(param.max)
      }
    }
  })

  it('only the race templates need a target date, carry dated targets and name a done event', () => {
    const races = GOAL_TEMPLATES.filter((t) => t.needsTargetDate).map((t) => t.key)
    expect(races).toEqual(['marathon', 'half_marathon', 'ten_k'])
    for (const template of GOAL_TEMPLATES) {
      const dated = template.targets.filter((t) => t.dueOn !== undefined)
      expect(dated.length > 0).toBe(template.needsTargetDate)
      expect(template.doneEventTitle !== undefined).toBe(template.needsTargetDate)
      expect(template.targets.some((t) => t.kind === 'checkpoint')).toBe(template.needsTargetDate)
    }
  })

  it('pins the marathon defaults: a weekly floor, a dated long run and a checkpoint', () => {
    const marathon = TEMPLATES_BY_KEY.marathon
    expect(marathon.params.map((p) => [p.key, p.defaultValue])).toEqual([
      ['weekly', 30],
      ['longRun', 32],
    ])
    expect(marathon.targets).toEqual([
      {
        measure: 'run_distance',
        label: 'Weekly running distance',
        kind: 'above',
        window: 'week',
        aggregation: 'sum',
        value: { param: 'weekly' },
      },
      {
        measure: 'run_distance',
        label: 'Longest run',
        kind: 'reach',
        window: 'entry',
        aggregation: 'max',
        comparator: 'gte',
        value: { param: 'longRun' },
        dueOn: { weeksBeforeTarget: 3 },
      },
      {
        measure: 'run_distance',
        label: 'Checkpoint run',
        kind: 'checkpoint',
        window: 'entry',
        aggregation: 'max',
        comparator: 'gte',
        value: 10,
        dueOn: { weeksBeforeTarget: 10 },
      },
    ])
    expect(TEMPLATES_BY_KEY.half_marathon.targets[2]?.dueOn).toEqual({ weeksBeforeTarget: 6 })
    expect(TEMPLATES_BY_KEY.ten_k.targets[2]?.value).toBe(5)
  })

  it('losing weight is a downward change of the typed amount', () => {
    expect(TEMPLATES_BY_KEY.lose_weight.targets[0]).toMatchObject({
      kind: 'change',
      value: { param: 'loss', times: -1 },
    })
  })

  it('gives every suggested habit a time of day, a length and a measure to ask for', () => {
    expect(DEFAULT_HABIT_START_MINUTES).toBeLessThan(EVENING_HABIT_START_MINUTES)
    for (const template of GOAL_TEMPLATES) {
      expect(template.habits.length).toBeGreaterThan(0)
      for (const habit of template.habits) {
        expect(habit.startMinutes).toBeGreaterThanOrEqual(0)
        expect(habit.startMinutes + habit.durationMin).toBeLessThan(MINUTES_PER_DAY)
        expect(habit.durationMin).toBe(DEFAULT_HABIT_DURATION_MIN)
        expect(habit.freq === 'weekly').toBe(habit.weekdays !== undefined)
        expect(template.measures.map((m) => m.key)).toContain(habit.promptMeasure)
      }
    }
    expect(TEMPLATES_BY_KEY.sleep_floor.habits[0]?.startMinutes).toBe(EVENING_HABIT_START_MINUTES)
    expect(TEMPLATES_BY_KEY.lose_weight.habits[0]?.startMinutes).toBe(DEFAULT_HABIT_START_MINUTES)
  })

  it('offers a treadmill run on the running templates alone, after the outdoor habits', () => {
    for (const template of GOAL_TEMPLATES) {
      const running = template.measures.some((m) => m.key === 'run_distance')
      const needing = template.habits.filter((habit) => habit.needs !== undefined)
      expect(needing.map((habit) => habit.title)).toEqual(running ? ['Treadmill run'] : [])
      if (!running) continue
      const treadmill = template.habits.at(-1)
      expect(treadmill).toMatchObject({
        needs: ['treadmill'],
        freq: 'weekly',
        weekdays: [3],
        weeklyTarget: 1,
        promptMeasure: 'run_distance',
      })
      // No weekday of its own is one of the outdoor runs'.
      const outdoor = template.habits.slice(0, -1).flatMap((habit) => habit.weekdays ?? [])
      expect(outdoor).not.toContain(3)
    }
  })
})
