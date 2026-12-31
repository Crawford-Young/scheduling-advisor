import {
  BASE_SLOT,
  MAX_WEEKDAY,
  MIN_WEEKDAY,
  type DayVariant,
  type SeriesSlot,
} from '@/lib/schemas/series-variants'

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

export const ALL_WEEKDAYS: readonly number[] = Array.from(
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
export function slotRunsOn(
  slot: { readonly weekdays?: readonly number[] },
  weekday: number,
): boolean {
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

/** One slot as it runs on one weekday of its rule. */
export interface WeekdaySlot extends DaySlot {
  readonly weekday: number
}

/** Whether a day says something its time of the series does not: its own title, start or length. */
function saysMore(rule: SlotRule, day: WeekdaySlot): boolean {
  const time = rule.slots.find((entry) => entry.slot === day.slot) ?? rule
  return (
    day.title !== rule.title ||
    day.startMinutes !== time.startMinutes ||
    day.durationMin !== time.durationMin
  )
}

/**
 * Every time of every weekday of the rule, Sunday first, when any of them has
 * a title, start or length the series' title and times do not already say;
 * else none. None for a monthly or yearly rule.
 */
export function distinctDays(rule: SlotRule): readonly WeekdaySlot[] {
  const days = ruleWeekdays(rule).flatMap((weekday) =>
    daySlots(rule, weekday).map((day) => ({ weekday, ...day })),
  )
  return days.some((day) => saysMore(rule, day)) ? days : []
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

/** A series' extra times and day variants. */
interface OwnTimes<V extends VariantKey> {
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly V[]
}

/**
 * What stays of a series' extra times and day variants once its rule runs on
 * `days`: a time that ran on none of them goes, and a variant goes with its day
 * or its time. A rule with no weekdays (monthly, yearly) keeps none. `slots`
 * replaces the list of times. The save (`mergedTimes`, src/server/core/series.ts)
 * and Cy's series card, which says what goes, both read it here.
 */
export function timesOnRuleDays<V extends VariantKey>(
  held: OwnTimes<V>,
  days: readonly number[],
  slots: readonly SeriesSlot[] = days.length === 0 ? [] : slotsOnRuleDays(held.slots, days),
): OwnTimes<V> {
  const dayVariants = held.dayVariants.filter((variant) => {
    if (!days.includes(variant.weekday)) return false
    const slot = slots.find((entry) => entry.slot === variant.slot)
    return variant.slot === undefined || (slot !== undefined && slotRunsOn(slot, variant.weekday))
  })
  return { slots, dayVariants }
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

/** A series once one of its times has given up a title of its own. */
export interface TitleDropped {
  /** The weekdays, on the rule or not, whose sessions of that time had the title. */
  readonly weekdays: readonly number[]
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly DayVariant[]
}

/**
 * `series` without the title one time has of its own on `weekday`, on every
 * weekday where that time has the same one, so it follows the series' title
 * there. A weekday where the time is called something else keeps that: where it
 * was the time's own title, which goes with the edited day's, the weekday takes
 * it as its own. Null when the time has no title of its own on `weekday`.
 */
export function titleDropped(
  series: WeekdayRule & {
    readonly slots: readonly SeriesSlot[]
    readonly dayVariants: readonly DayVariant[]
  },
  { weekday, slot }: Required<VariantKey>,
): TitleDropped | null {
  const time = series.slots.find((entry) => entry.slot === slot)
  const titleOn = (day: number): string | undefined =>
    variantAt(series.dayVariants, day, slot)?.title ?? time?.title
  const own = titleOn(weekday)
  if (own === undefined) return null
  const weekdays = ALL_WEEKDAYS.filter((day) => titleOn(day) === own)
  const others = series.dayVariants.filter((variant) => (variant.slot ?? BASE_SLOT) !== slot)
  const ofTime = ALL_WEEKDAYS.flatMap((day) => {
    const variant: DayVariant = {
      ...(variantAt(series.dayVariants, day, slot) ?? {
        weekday: day,
        ...(slot === BASE_SLOT ? {} : { slot }),
      }),
    }
    const runs = time !== undefined && slotRunsOn(time, day) && ruleWeekdays(series).includes(day)
    if (weekdays.includes(day)) delete variant.title
    else if (runs) variant.title = titleOn(day)
    return ownsAField(variant) ? [variant] : []
  })
  return {
    weekdays,
    slots: series.slots.map((entry) => {
      if (entry.slot !== slot) return entry
      const untitled: SeriesSlot = { ...entry }
      delete untitled.title
      return untitled
    }),
    dayVariants: [...others, ...ofTime].sort(
      (a, b) => a.weekday - b.weekday || (a.slot ?? BASE_SLOT) - (b.slot ?? BASE_SLOT),
    ),
  }
}

/** When one time of the day starts and how long it is. */
export interface StartAndLength {
  readonly startMinutes: number
  readonly durationMin: number
}
