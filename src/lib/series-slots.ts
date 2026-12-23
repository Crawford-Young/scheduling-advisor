import { BASE_SLOT, MAX_WEEKDAY, MIN_WEEKDAY, type SeriesSlot } from '@/lib/schemas/series-variants'

// Several times a day in one series (cybond-specs#58). A series' own start and
// length are slot 0; `event_series.slots` holds the others, each numbered. A
// day variant changes one slot on one weekday. Pure, so generation, the edits,
// the dialog and every read share one answer to "what runs on this day".

/** The weekday and slot a day variant is for; no slot is the series' own. */
interface VariantKey {
  readonly weekday: number
  readonly slot?: number
}

interface TimedVariant extends VariantKey {
  readonly title?: string
  readonly startMinutes?: number
  readonly durationMin?: number
}

/** The rule fields that say which weekdays a series runs on. */
export interface WeekdayRule {
  readonly freq: 'daily' | 'weekly' | 'monthly' | 'yearly'
  readonly weekdays: readonly number[] | null
}

/** What a series' times are read from. */
export interface SlotTimes {
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly TimedVariant[]
}

export interface SlotRule extends SlotTimes, WeekdayRule {}

/** One slot as it runs on one weekday, its variant read. */
export interface DaySlot {
  readonly slot: number
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
}

export interface SlotClash {
  readonly weekday: number
  readonly startMinutes: number
}

const ALL_WEEKDAYS: readonly number[] = Array.from(
  { length: MAX_WEEKDAY - MIN_WEEKDAY + 1 },
  (_, index) => MIN_WEEKDAY + index,
)

/** The variant of one slot on one weekday, if the series has one. */
export function variantAt<V extends VariantKey>(
  variants: readonly V[],
  weekday: number,
  slot: number,
): V | undefined {
  return variants.find((v) => v.weekday === weekday && (v.slot ?? BASE_SLOT) === slot)
}

/** The weekdays a rule runs on, Sunday first; none for a monthly or yearly rule. */
export function ruleWeekdays({ freq, weekdays }: WeekdayRule): readonly number[] {
  if (freq === 'daily') return ALL_WEEKDAYS
  if (freq !== 'weekly') return []
  return ALL_WEEKDAYS.filter((day) => weekdays?.includes(day))
}

/** Whether an extra slot runs on a weekday of its rule: every one unless it lists its own. */
export function slotRunsOn(slot: Pick<SeriesSlot, 'weekdays'>, weekday: number): boolean {
  return slot.weekdays === undefined || slot.weekdays.includes(weekday)
}

/** Every slot that runs on `weekday` (a day of the rule), in time order. */
export function daySlots(series: SlotTimes, weekday: number): readonly DaySlot[] {
  const base = {
    slot: BASE_SLOT,
    startMinutes: series.startMinutes,
    durationMin: series.durationMin,
  }
  return [base, ...series.slots.filter((slot) => slotRunsOn(slot, weekday))]
    .map((entry: Omit<SeriesSlot, 'weekdays'>) => {
      const variant = variantAt(series.dayVariants, weekday, entry.slot)
      return {
        slot: entry.slot,
        title: variant?.title ?? entry.title ?? series.title,
        startMinutes: variant?.startMinutes ?? entry.startMinutes,
        durationMin: variant?.durationMin ?? entry.durationMin,
      }
    })
    .sort((a, b) => a.startMinutes - b.startMinutes)
}

/** The first weekday on which two slots start together, or null. */
export function slotClash(rule: SlotRule): SlotClash | null {
  for (const weekday of ruleWeekdays(rule)) {
    const starts = daySlots(rule, weekday).map(({ startMinutes }) => startMinutes)
    const startMinutes = starts.find((start, index) => index > 0 && start === starts[index - 1])
    if (startMinutes !== undefined) return { weekday, startMinutes }
  }
  return null
}

/** The slots left when the rule runs on `days`: each loses the days it left, and goes with its last. */
export function slotsOnRuleDays(
  slots: readonly SeriesSlot[],
  days: readonly number[],
): SeriesSlot[] {
  return slots.flatMap((slot) => {
    if (slot.weekdays === undefined) return [slot]
    const [first, ...rest] = slot.weekdays.filter((day) => days.includes(day))
    return first === undefined ? [] : [{ ...slot, weekdays: [first, ...rest] }]
  })
}

/** The rule's weekdays one slot runs on; none for a number the series does not have. */
export function slotDays(rule: SlotRule, slot: number): readonly number[] {
  return ruleWeekdays(rule).filter((day) =>
    daySlots(rule, day).some((entry) => entry.slot === slot),
  )
}

/** A number no slot has had: one above every number `taken`, the series' own 0 included. */
export function nextSlotNumber(taken: Iterable<number>): number {
  return Math.max(BASE_SLOT, ...taken) + 1
}

/** Whether a variant names a field of its own, not only the weekday and slot it stands for. */
export function ownsAField(variant: object): boolean {
  return Object.entries(variant).some(
    ([key, value]) => key !== 'weekday' && key !== 'slot' && value !== undefined,
  )
}

/** When one time of the day starts and how long it is. */
export interface StartAndLength {
  readonly startMinutes: number
  readonly durationMin: number
}
