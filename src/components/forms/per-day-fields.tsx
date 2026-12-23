'use client'

// The "Per day" section of the series edit dialog (cybond-specs#46): one row per
// weekday (and time of it, cybond-specs#58) that has its own title, start or
// length, each editable in place, and
// the rule's other days to add (#888). A field left empty, or a start cleared,
// falls back to the series' own (shown as the placeholder or the start). The
// dialog writes the list through `updateSeries`' `dayVariants`.
import { useId } from 'react'
import { Button, Input, Label, NumberInput, TimeInput } from '@/lib/ui'
import { BASE_SLOT, type DayVariant, type SeriesSlot } from '@/lib/schemas/series-variants'
import { variantAt } from '@/lib/series-slots'
import type { SeriesFreq } from '@/lib/schemas/series'
import { weekdayName } from '@/lib/series-pattern-words'
import { minutesToTimeString, timeStringToMinutes } from '@/lib/time-of-day'

/** A day's own length runs from one minute to a whole day, as the series' does. */
const MIN_LENGTH_MIN = 1
const MAX_LENGTH_MIN = 24 * 60
/** The series' own start and length are time 1, so its extra times count from 2. */
const FIRST_EXTRA_TIME = 2
/** Every weekday, Sunday first (`Date#getDay()`). */
const EVERY_WEEKDAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6]

/** The message under a day's length that is not a whole number of minutes in range (#888). */
export const DAY_LENGTH_ERROR = `Length must be a whole number of minutes from ${MIN_LENGTH_MIN} to ${MAX_LENGTH_MIN}.`

/** Whether `length` is a day length the series takes: whole minutes, one to a whole day. */
export function isValidDayLength(length: number): boolean {
  return Number.isInteger(length) && length >= MIN_LENGTH_MIN && length <= MAX_LENGTH_MIN
}

export interface PerDayFieldsProps {
  readonly variants: readonly DayVariant[]
  readonly onChange: (next: readonly DayVariant[]) => void
  /** The series' title, start and length: what a day without its own shows. */
  readonly baseTitle: string
  readonly baseStartMinutes: number
  readonly baseDurationMin: number
  /** The series' extra times on its rule's days (cybond-specs#58), in the order they are numbered. */
  readonly slots: readonly SeriesSlot[]
  /** The rule's weekdays: each one with no variant is offered to add (#888). */
  readonly ruleDays: readonly number[]
  /** False for an all-day series: only the titles apply. */
  readonly showTime: boolean
  /** True while the series is fixed: its time is read-only, titles stay editable. */
  readonly timeDisabled: boolean
  readonly timeDescribedBy?: string
  readonly use24h: boolean
}

/** The weekdays a rule runs on: every one when daily, its picked days when weekly, else none. */
export function ruleDaysOf(
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly number[] {
  if (freq === 'daily') return EVERY_WEEKDAY
  return freq === 'weekly' ? weekdays : []
}

/** The variants a series with this rule keeps: daily keeps all, weekly its picked days. */
export function variantsOnRuleDays(
  variants: readonly DayVariant[],
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly DayVariant[] {
  const days = ruleDaysOf(freq, weekdays)
  return variants.filter((v) => days.includes(v.weekday))
}

/** The slot a variant stands for: the series' own when it names none. */
function slotOf(variant: DayVariant): number {
  return variant.slot ?? BASE_SLOT
}

/** Weekday order, and slot order within a weekday: the order variants are stored in. */
export function byDayAndSlot(a: DayVariant, b: DayVariant): number {
  return a.weekday - b.weekday || slotOf(a) - slotOf(b)
}

/** What an extra time is called in the dialog; the series' own is time 1. */
export function slotName(slots: readonly SeriesSlot[], slot: number): string {
  return `time ${slots.findIndex((entry) => entry.slot === slot) + FIRST_EXTRA_TIME}`
}

/**
 * Each day's start and length put back as `seeded` had them; titles stay as
 * edited. The fields of an extra time removed since come back whole with it.
 */
export function withSeededTimes(
  edited: readonly DayVariant[],
  seeded: readonly DayVariant[],
): readonly DayVariant[] {
  const removed = seeded.filter(
    (s) => slotOf(s) !== BASE_SLOT && variantAt(edited, s.weekday, slotOf(s)) === undefined,
  )
  const restored = edited.map((v) => {
    const seed = variantAt(seeded, v.weekday, slotOf(v))
    return withField(
      withField(v, 'startMinutes', seed?.startMinutes),
      'durationMin',
      seed?.durationMin,
    )
  })
  return [...restored, ...removed].sort(byDayAndSlot)
}

/** What a row edits: a title, a start and a length, each absent when it falls back. */
interface TimeFields {
  readonly title?: string
  readonly startMinutes?: number
  readonly durationMin?: number
}

/** `row` with `field` set to `value`, or without it when `value` is undefined. */
function withField<T extends TimeFields, K extends keyof TimeFields>(
  row: T,
  field: K,
  value: T[K] | undefined,
): T {
  const next: T = { ...row }
  if (value === undefined) delete next[field]
  else next[field] = value
  return next
}

interface TimeRowProps<T extends TimeFields> extends Pick<
  PerDayFieldsProps,
  | 'baseTitle'
  | 'baseStartMinutes'
  | 'baseDurationMin'
  | 'showTime'
  | 'timeDisabled'
  | 'timeDescribedBy'
  | 'use24h'
> {
  /** What the row is for: "Monday", "Time 2". Names each of its fields. */
  readonly name: string
  /** Added to the row's own heading: the days a time is limited to. */
  readonly note?: string
  readonly weekday?: number
  readonly row: T
  readonly onChange: (next: T) => void
  /**
   * An extra time: it has its own start and length, so neither falls back to
   * the series' (an emptied length is kept as 0, shown empty and refused), and
   * all of it is read-only while the time is.
   */
  readonly onRemove?: () => void
}

/** One row of the dialog's day and time lists: a title, a start and a length. */
export function TimeRow<T extends TimeFields>({
  name,
  note,
  weekday,
  row,
  onChange,
  onRemove,
  baseTitle,
  baseStartMinutes,
  baseDurationMin,
  showTime,
  timeDisabled,
  timeDescribedBy,
  use24h,
}: TimeRowProps<T>): React.JSX.Element {
  const id = useId()
  const ownTime = onRemove !== undefined
  const headingId = `${id}-heading`
  const titleId = `${id}-title`
  const lengthId = `${id}-length`
  const lengthErrorId = `${id}-length-error`
  const lengthInvalid = row.durationMin !== undefined && !isValidDayLength(row.durationMin)
  const lengthDescribedBy =
    [timeDescribedBy, lengthInvalid ? lengthErrorId : undefined]
      .filter((describedBy) => describedBy !== undefined)
      .join(' ') || undefined
  return (
    <li>
      <div
        role="group"
        aria-labelledby={headingId}
        data-weekday={weekday}
        className="flex flex-col gap-2"
      >
        <div className="flex items-center justify-between gap-2">
          <span id={headingId} className="text-sm font-medium">
            {note === undefined ? name : `${name} (${note})`}
          </span>
          {ownTime && !timeDisabled && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove ${name.toLowerCase()}`}
              onClick={onRemove}
            >
              Remove
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-40 flex-1 flex-col gap-1.5">
            <Label htmlFor={titleId}>Title</Label>
            <Input
              id={titleId}
              aria-label={`${name} title`}
              value={row.title ?? ''}
              placeholder={baseTitle}
              disabled={ownTime && timeDisabled}
              onChange={(e) =>
                onChange(
                  withField(row, 'title', e.target.value === '' ? undefined : e.target.value),
                )
              }
            />
          </div>
          {showTime && (
            <>
              <div className="flex flex-col gap-1.5">
                <Label>Start</Label>
                <div className="flex items-center gap-1">
                  <TimeInput
                    label={`${name} start`}
                    value={minutesToTimeString(row.startMinutes ?? baseStartMinutes)}
                    onChange={(time) =>
                      onChange(withField(row, 'startMinutes', timeStringToMinutes(time)))
                    }
                    use24h={use24h}
                    size="md"
                    disabled={timeDisabled}
                    aria-describedby={timeDescribedBy}
                  />
                  {row.startMinutes !== undefined && !ownTime && !timeDisabled && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Clear ${name} start`}
                      onClick={() => onChange(withField(row, 'startMinutes', undefined))}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </div>
              <div className="flex w-24 flex-col gap-1.5">
                <Label htmlFor={lengthId}>Length (min)</Label>
                <NumberInput
                  id={lengthId}
                  aria-label={`${name} length`}
                  allowEmpty
                  value={ownTime ? row.durationMin || undefined : row.durationMin}
                  placeholder={ownTime ? undefined : String(baseDurationMin)}
                  onChange={(length) =>
                    onChange(withField(row, 'durationMin', ownTime ? (length ?? 0) : length))
                  }
                  min={MIN_LENGTH_MIN}
                  max={MAX_LENGTH_MIN}
                  disabled={timeDisabled}
                  aria-invalid={lengthInvalid || undefined}
                  aria-describedby={lengthDescribedBy}
                />
              </div>
            </>
          )}
        </div>
        {showTime && lengthInvalid && (
          <p id={lengthErrorId} className="text-destructive-text text-sm">
            {DAY_LENGTH_ERROR}
          </p>
        )}
      </div>
    </li>
  )
}

export function PerDayFields({
  variants,
  onChange,
  ruleDays,
  slots,
  baseTitle,
  baseStartMinutes,
  baseDurationMin,
  ...rest
}: PerDayFieldsProps): React.JSX.Element {
  const headingId = useId()
  const addId = useId()
  const addable = EVERY_WEEKDAY.filter(
    (weekday) =>
      ruleDays.includes(weekday) && variantAt(variants, weekday, BASE_SLOT) === undefined,
  )
  function add(weekday: number): void {
    onChange([...variants, { weekday }].sort(byDayAndSlot))
  }
  return (
    <section
      aria-labelledby={headingId}
      className="border-border flex flex-col gap-3 border-t pt-3"
    >
      <h3 id={headingId} className="text-sm leading-none font-medium">
        Per day
      </h3>
      <ol className="flex flex-col gap-4">
        {variants.map((variant) => {
          const day = weekdayName(variant.weekday)
          const slot = slots.find((entry) => entry.slot === variant.slot)
          return (
            <TimeRow
              key={`${variant.weekday}-${slotOf(variant)}`}
              name={slot === undefined ? day : `${day}, ${slotName(slots, slot.slot)}`}
              weekday={variant.weekday}
              row={variant}
              onChange={(next) => onChange(variants.map((v) => (v === variant ? next : v)))}
              baseTitle={slot?.title ?? baseTitle}
              baseStartMinutes={slot?.startMinutes ?? baseStartMinutes}
              baseDurationMin={slot?.durationMin ?? baseDurationMin}
              {...rest}
            />
          )
        })}
      </ol>
      {addable.length > 0 && (
        <div role="group" aria-labelledby={addId} className="flex flex-wrap items-center gap-2">
          <span id={addId} className="text-muted-foreground text-sm">
            Add a day
          </span>
          {addable.map((weekday) => (
            <Button
              key={weekday}
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Add ${weekdayName(weekday)}`}
              onClick={() => add(weekday)}
            >
              {weekdayName(weekday)}
            </Button>
          ))}
        </div>
      )}
    </section>
  )
}
