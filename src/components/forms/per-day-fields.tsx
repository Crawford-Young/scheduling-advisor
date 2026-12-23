'use client'

// The "Per day" section of the series edit dialog (cybond-specs#46): one row per
// weekday that has its own title, start or length, each editable in place, and
// the rule's other days to add (#888). A field left empty, or a start cleared,
// falls back to the series' own (shown as the placeholder or the start). The
// dialog writes the list through `updateSeries`' `dayVariants`.
import { useId } from 'react'
import { Button, Input, Label, NumberInput, TimeInput } from '@/lib/ui'
import type { DayVariant } from '@/lib/schemas/series-variants'
import type { SeriesFreq } from '@/lib/schemas/series'
import { weekdayName } from '@/lib/series-pattern-words'
import { minutesToTimeString, timeStringToMinutes } from '@/lib/time-of-day'

/** A day's own length runs from one minute to a whole day, as the series' does. */
const MIN_LENGTH_MIN = 1
const MAX_LENGTH_MIN = 24 * 60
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

/** Each day's start and length put back as `seeded` had them; titles stay as edited. */
export function withSeededTimes(
  edited: readonly DayVariant[],
  seeded: readonly DayVariant[],
): readonly DayVariant[] {
  return edited.map((v) => {
    const seed = seeded.find((s) => s.weekday === v.weekday)
    return withField(
      withField(v, 'startMinutes', seed?.startMinutes),
      'durationMin',
      seed?.durationMin,
    )
  })
}

type VariantField = 'title' | 'startMinutes' | 'durationMin'

/** `variant` with `field` set to `value`, or without it when `value` is undefined. */
function withField<K extends VariantField>(
  variant: DayVariant,
  field: K,
  value: DayVariant[K] | undefined,
): DayVariant {
  const next: DayVariant = { ...variant }
  if (value === undefined) delete next[field]
  else next[field] = value
  return next
}

interface DayRowProps extends Omit<PerDayFieldsProps, 'variants' | 'onChange' | 'ruleDays'> {
  readonly variant: DayVariant
  readonly onChange: (next: DayVariant) => void
}

function DayRow({
  variant,
  onChange,
  baseTitle,
  baseStartMinutes,
  baseDurationMin,
  showTime,
  timeDisabled,
  timeDescribedBy,
  use24h,
}: DayRowProps): React.JSX.Element {
  const id = useId()
  const day = weekdayName(variant.weekday)
  const dayId = `${id}-day`
  const titleId = `${id}-title`
  const lengthId = `${id}-length`
  const lengthErrorId = `${id}-length-error`
  const lengthInvalid = variant.durationMin !== undefined && !isValidDayLength(variant.durationMin)
  const lengthDescribedBy =
    [timeDescribedBy, lengthInvalid ? lengthErrorId : undefined]
      .filter((describedBy) => describedBy !== undefined)
      .join(' ') || undefined
  return (
    <li>
      <div
        role="group"
        aria-labelledby={dayId}
        data-weekday={variant.weekday}
        className="flex flex-col gap-2"
      >
        <span id={dayId} className="text-sm font-medium">
          {day}
        </span>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-40 flex-1 flex-col gap-1.5">
            <Label htmlFor={titleId}>Title</Label>
            <Input
              id={titleId}
              aria-label={`${day} title`}
              value={variant.title ?? ''}
              placeholder={baseTitle}
              onChange={(e) =>
                onChange(
                  withField(variant, 'title', e.target.value === '' ? undefined : e.target.value),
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
                    label={`${day} start`}
                    value={minutesToTimeString(variant.startMinutes ?? baseStartMinutes)}
                    onChange={(time) =>
                      onChange(withField(variant, 'startMinutes', timeStringToMinutes(time)))
                    }
                    use24h={use24h}
                    size="md"
                    disabled={timeDisabled}
                    aria-describedby={timeDescribedBy}
                  />
                  {variant.startMinutes !== undefined && !timeDisabled && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Clear ${day} start`}
                      onClick={() => onChange(withField(variant, 'startMinutes', undefined))}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </div>
              <div className="flex w-24 flex-col gap-1.5 pointer-coarse:w-34">
                <Label htmlFor={lengthId}>Length (min)</Label>
                <NumberInput
                  id={lengthId}
                  aria-label={`${day} length`}
                  allowEmpty
                  value={variant.durationMin}
                  placeholder={String(baseDurationMin)}
                  onChange={(length) => onChange(withField(variant, 'durationMin', length))}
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
  ...rest
}: PerDayFieldsProps): React.JSX.Element {
  const headingId = useId()
  const addId = useId()
  const addable = EVERY_WEEKDAY.filter(
    (weekday) => ruleDays.includes(weekday) && !variants.some((v) => v.weekday === weekday),
  )
  function add(weekday: number): void {
    onChange([...variants, { weekday }].sort((a, b) => a.weekday - b.weekday))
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
        {variants.map((variant) => (
          <DayRow
            key={variant.weekday}
            variant={variant}
            onChange={(next) =>
              onChange(variants.map((v) => (v.weekday === next.weekday ? next : v)))
            }
            {...rest}
          />
        ))}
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
