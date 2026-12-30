'use client'

import * as React from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { Row } from '@/components/ui-shims/row'
import { TimeRangeInput } from '@/components/ui-shims/time-range-input'
import {
  minutesToTimeString,
  timeStringToMinutes,
  windDownMinutes,
  windDownTime,
} from '@/lib/time-of-day'
import { SettingsSection } from './settings-section'
import { WEEKDAYS, type DayHours, type DayOverrideState } from './calendar-section'

const EXPLANATION =
  'Use different wake and sleep hours on specific days. Days without an override use your default hours.'
const ADD_DAY_ID = 'add-day-override'
// Radix Select shows its placeholder for an empty value, so the picker resets after each pick.
const NO_DAY = ''

interface DayOverridesSectionProps {
  readonly overrides: DayOverrideState
  /** The default hours a newly added day starts from. */
  readonly defaults: DayHours
  readonly use24h: boolean
  readonly onChange: (next: DayOverrideState) => void
}

/**
 * Per-day wake and sleep hours (`calendarPrefs.dayOverrides`) in their own
 * section: what an override does, the days that have one, a picker to add a
 * day, and Clear per day or all at once. Every change is a draft the page's
 * one Save sends, so Discard undoes a Clear all.
 */
export function DayOverridesSection({
  overrides,
  defaults,
  use24h,
  onChange,
}: DayOverridesSectionProps): React.JSX.Element {
  const days = WEEKDAYS.map((name, index) => ({ name, key: String(index) }))
  const listed = days
    .map((day) => ({ ...day, hours: overrides[day.key] }))
    .filter((day): day is typeof day & { hours: DayHours } => day.hours != null)
  const addable = days.filter((day) => overrides[day.key] == null)

  // Clear, Clear all and the seventh add unmount the control that was just
  // pressed; focus moves to the picker (or the list container when the picker
  // is gone too) so keyboard and screen-reader users are not dropped on <body>.
  const containerRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLUListElement>(null)
  const refocusRef = React.useRef(false)
  React.useEffect(() => {
    if (!refocusRef.current) return
    refocusRef.current = false
    const picker = document.getElementById(ADD_DAY_ID)
    ;(picker ?? listRef.current ?? containerRef.current)?.focus()
  }, [overrides])

  function setDay(key: string, hours: DayHours | null): void {
    if (hours === null || (overrides[key] == null && addable.length === 1)) {
      refocusRef.current = true
    }
    onChange({ ...overrides, [key]: hours })
  }

  function clearAll(): void {
    refocusRef.current = true
    onChange(Object.fromEntries(days.map((day) => [day.key, null])))
  }

  return (
    <SettingsSection id="day-overrides" title="Day overrides" description={EXPLANATION}>
      <div ref={containerRef} tabIndex={-1} className="divide-border divide-y outline-none">
        {listed.length > 0 ? (
          <ul
            ref={listRef}
            tabIndex={-1}
            aria-label="Day overrides"
            className="divide-border divide-y outline-none"
          >
            {listed.map(({ name, key, hours }) => {
              const id = `day-${key}-hours`
              return (
                <li key={key}>
                  <Row
                    label={name}
                    htmlFor={id}
                    stackTrailing
                    trailing={
                      <div className="flex flex-wrap items-center gap-1">
                        <TimeRangeInput
                          id={id}
                          label={name}
                          startLabel="Wake"
                          endLabel="Sleep"
                          start={minutesToTimeString(hours.wake)}
                          end={windDownTime(hours.sleep)}
                          onStartChange={(next) =>
                            setDay(key, { wake: timeStringToMinutes(next), sleep: hours.sleep })
                          }
                          onEndChange={(next) =>
                            setDay(key, { wake: hours.wake, sleep: windDownMinutes(next) })
                          }
                          use24h={use24h}
                        />
                        <HeldButton
                          size="lg"
                          variant="ghost"
                          aria-label={`Clear ${name}`}
                          className="h-11 px-3"
                          onClick={() => setDay(key, null)}
                        >
                          Clear
                        </HeldButton>
                      </div>
                    }
                  />
                </li>
              )
            })}
          </ul>
        ) : null}
        {addable.length > 0 ? (
          <Row
            label="Add a day"
            htmlFor={ADD_DAY_ID}
            description={listed.length === 0 ? 'No overrides yet.' : undefined}
            trailing={
              <Select
                value={NO_DAY}
                onValueChange={(key) => setDay(key, { wake: defaults.wake, sleep: defaults.sleep })}
              >
                <SelectTrigger id={ADD_DAY_ID} aria-label="Add a day" className="h-11 w-44">
                  <SelectValue placeholder="Choose a day" />
                </SelectTrigger>
                <SelectContent>
                  {addable.map(({ name, key }) => (
                    <SelectItem key={key} value={key}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        ) : null}
        {listed.length > 0 ? (
          <div className="flex justify-end py-2">
            <HeldButton
              size="lg"
              variant="outline"
              aria-label="Clear all overrides"
              className="h-11"
              onClick={clearAll}
            >
              Clear all
            </HeldButton>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  )
}
