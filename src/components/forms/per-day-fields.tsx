'use client'

// The "Per day" section of the series edit dialog (cybond-specs#46): one row per
// weekday that has its own title, start or length, each editable in place. A
// field left empty falls back to the series' own (shown as the placeholder or the
// start). The dialog writes the list through `updateSeries`' `dayVariants`.
import { useId } from 'react'
import { Input, Label, NumberInput, TimeInput } from '@/lib/ui'
import type { DayVariant } from '@/lib/schemas/series-variants'
import type { SeriesFreq } from '@/lib/schemas/series'
import { weekdayName } from '@/lib/series-pattern-words'
import { minutesToTimeString, timeStringToMinutes } from '@/lib/time-of-day'

/** A day's own length runs from one minute to a whole day, as the series' does. */
const MIN_LENGTH_MIN = 1
const MAX_LENGTH_MIN = 24 * 60

export interface PerDayFieldsProps {
  readonly variants: readonly DayVariant[]
  readonly onChange: (next: readonly DayVariant[]) => void
  /** The series' title, start and length: what a day without its own shows. */
  readonly baseTitle: string
  readonly baseStartMinutes: number
  readonly baseDurationMin: number
  /** False for an all-day series: only the titles apply. */
  readonly showTime: boolean
  /** True while the series is fixed: its time is read-only, titles stay editable. */
  readonly timeDisabled: boolean
  readonly timeDescribedBy?: string
  readonly use24h: boolean
}

/** The variants a series with this rule keeps: daily keeps all, weekly its picked days. */
export function variantsOnRuleDays(
  variants: readonly DayVariant[],
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly DayVariant[] {
  if (freq === 'daily') return variants
  if (freq === 'weekly') return variants.filter((v) => weekdays.includes(v.weekday))
  return []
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

interface DayRowProps extends Omit<PerDayFieldsProps, 'variants' | 'onChange'> {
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
              </div>
              <div className="flex w-24 flex-col gap-1.5">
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
                  aria-describedby={timeDescribedBy}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </li>
  )
}

export function PerDayFields({
  variants,
  onChange,
  ...rest
}: PerDayFieldsProps): React.JSX.Element {
  const headingId = useId()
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
    </section>
  )
}
