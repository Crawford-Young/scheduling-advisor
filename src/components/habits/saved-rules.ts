import type { SeriesFreq } from '@/lib/schemas/series'
import type { SeriesSlot } from '@/lib/schemas/series-variants'

// The rule this tab last saved of each series. The dialog can open again before
// the page has the saved row, and a save names the time and the extra times it
// was typed over: read off the older row, they would be refused as changed.

/** When a series repeats: its pattern, its time and the extra times a day. */
interface SeriesRule {
  readonly freq: SeriesFreq
  readonly weekdays: readonly number[] | null
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
  readonly startMinutes: number
  readonly durationMin: number
  readonly slots: readonly SeriesSlot[]
}

interface SavedSeries extends SeriesRule {
  readonly id: string
  /** Every write of the row moves it on. */
  readonly updatedAt: Date
}

interface SeriesOnPage extends SeriesRule {
  readonly id: string
  /** ISO instant. */
  readonly updatedAt: string
}

interface SavedRule {
  readonly rule: SeriesRule
  readonly updatedAt: Date
}

const savedRules = new Map<string, SavedRule>()

/** For every save that went through, with the row it answered. */
export function rememberSavedRule(saved: SavedSeries): void {
  const { freq, weekdays, dayOfMonth, nthOrdinal, nthWeekday, month } = saved
  const { startMinutes, durationMin, slots } = saved
  const pattern = { freq, weekdays, dayOfMonth, nthOrdinal, nthWeekday, month }
  savedRules.set(saved.id, {
    rule: { ...pattern, startMinutes, durationMin, slots },
    updatedAt: saved.updatedAt,
  })
}

/** `row` with the rule just saved, until the row is that save's or a later one. */
export function withSavedRule<Row extends SeriesOnPage>(row: Row): Row {
  const saved = savedRules.get(row.id)
  if (saved !== undefined && saved.updatedAt > new Date(row.updatedAt)) {
    return { ...row, ...saved.rule }
  }
  savedRules.delete(row.id)
  return row
}
