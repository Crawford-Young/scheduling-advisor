'use client'

// "Times a day" in the event dialog (cybond-specs#58): the extra times of a
// daily or weekly series, listed under "Per day". The start and end above them
// are time 1; each extra time has its own start and length and may have its own
// title. The dialog sends the whole list as `slots`.
import { useId, useRef } from 'react'
import { Button } from '@/lib/ui'
import { SERIES_SLOTS_IMPORTED } from '@/lib/refusals'
import { MAX_SERIES_SLOTS, type SeriesSlot } from '@/lib/schemas/series-variants'
import { nextSlotNumber, slotsOnRuleDays } from '@/lib/series-slots'
import { weekdayName } from '@/lib/series-pattern-words'
import { slotName, TimeRow, type PerDayFieldsProps } from './per-day-fields'

const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const SHORT_NAME_LENGTH = 3

export interface SeriesTimesFieldsProps extends Pick<
  PerDayFieldsProps,
  | 'ruleDays'
  | 'baseTitle'
  | 'baseStartMinutes'
  | 'baseDurationMin'
  | 'timeDisabled'
  | 'timeDescribedBy'
  | 'use24h'
> {
  /** Every extra time, one whose own days are all off the rule included (it is not listed). */
  readonly slots: readonly SeriesSlot[]
  readonly onChange: (next: readonly SeriesSlot[]) => void
  /** Numbers the stored series has given out, so a new time never takes one again. */
  readonly takenNumbers: readonly number[]
  /** A series from Google Calendar takes one time a day: says so in place of the button. */
  readonly imported: boolean
}

/** An hour after the latest time of the day, or the next hour on that no time starts at. */
function nextStart(starts: readonly number[]): number {
  let start = Math.max(...starts)
  do start = (start + MINUTES_PER_HOUR) % MINUTES_PER_DAY
  while (starts.includes(start))
  return start
}

export function SeriesTimesFields({
  slots,
  onChange,
  takenNumbers,
  ruleDays,
  imported,
  ...rest
}: SeriesTimesFieldsProps): React.JSX.Element {
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const listed = slotsOnRuleDays(slots, ruleDays)

  function add(): void {
    onChange([
      ...slots,
      {
        slot: nextSlotNumber([...takenNumbers, ...slots.map(({ slot }) => slot)]),
        startMinutes: nextStart([rest.baseStartMinutes, ...slots.map((s) => s.startMinutes)]),
        durationMin: rest.baseDurationMin,
      },
    ])
  }

  function remove(slot: number): void {
    onChange(slots.filter((entry) => entry.slot !== slot))
    // The pressed button goes with its row.
    headingRef.current?.focus()
  }

  return (
    <section
      aria-labelledby={headingId}
      className="border-border flex flex-col gap-3 border-t pt-3"
    >
      <h3
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-sm leading-none font-medium outline-none"
      >
        Times a day
      </h3>
      {listed.length > 0 && (
        <>
          <p className="text-muted-foreground text-sm">Time 1 is the start and end above.</p>
          <ol className="flex flex-col gap-4">
            {listed.map(({ slot, weekdays }) => {
              const name = slotName(listed, slot)
              return (
                <TimeRow
                  key={slot}
                  name={`${name.charAt(0).toUpperCase()}${name.slice(1)}`}
                  note={weekdays?.map((d) => weekdayName(d).slice(0, SHORT_NAME_LENGTH)).join(', ')}
                  // The stored time, its days off the rule now included.
                  row={slots.find((entry) => entry.slot === slot)!}
                  onChange={(next) =>
                    onChange(slots.map((entry) => (entry.slot === slot ? next : entry)))
                  }
                  onRemove={() => remove(slot)}
                  showTime
                  {...rest}
                />
              )
            })}
          </ol>
        </>
      )}
      {imported ? (
        <p className="text-muted-foreground text-sm">{SERIES_SLOTS_IMPORTED}</p>
      ) : (
        !rest.timeDisabled &&
        slots.length < MAX_SERIES_SLOTS && (
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={add}>
            Add a time
          </Button>
        )
      )}
    </section>
  )
}
