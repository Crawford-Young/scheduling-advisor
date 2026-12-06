'use client'

import * as React from 'react'
import {
  NumberInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { TimeRangeInput } from '@/components/ui-shims/time-range-input'
import type { CalendarDayOverrides, UpdateWakeSleep } from '@/lib/schemas/calendar-prefs'
import type { Visibility } from '@/lib/schemas/visibility'
import { MAX_DISPLAY_MINUTES } from '@/lib/calendar-windows'
import { cn } from '@/lib/utils'
import { SettingsSection } from './settings-section'

const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const
const WEEKDAY_SHORT_LENGTH = 3

const MINUTES_PER_HOUR = 60
const TIME_PAD_LENGTH = 2

const TTL_MIN_DAYS = 1
const TTL_MAX_DAYS = 365
const DEFAULT_TTL_DAYS = 30

const VISIBILITY_OPTIONS: readonly { readonly value: Visibility; readonly label: string }[] = [
  { value: 'public', label: 'Public' },
  { value: 'friends', label: 'Friends' },
  { value: 'busy', label: 'Busy (time only)' },
  { value: 'private', label: 'Private' },
]

const SHARE_DETAILS_HELP_ID = 'share-details-by-default-help'

function minutesToTimeString(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR)
  const minutes = totalMinutes % MINUTES_PER_HOUR
  return `${String(hours).padStart(TIME_PAD_LENGTH, '0')}:${String(minutes).padStart(TIME_PAD_LENGTH, '0')}`
}

function timeStringToMinutes(value: string): number {
  const [hourStr = '0', minuteStr = '0'] = value.split(':')
  return parseInt(hourStr, 10) * MINUTES_PER_HOUR + parseInt(minuteStr, 10)
}

interface DayHours {
  readonly wake: number
  readonly sleep: number
}

/** Keyed '0' (Sunday) to '6'; null when the day uses the daily hours. */
type DayOverrideState = Readonly<Record<string, DayHours | null>>

export interface CalendarDraft {
  readonly wake: number
  readonly sleep: number
  readonly use24h: boolean
  readonly dayOverrides: DayOverrideState
  readonly ttlEnabled: boolean
  readonly ttlDays: number
  readonly defaultVisibility: Visibility
  readonly shareDetailsByDefault: boolean
}

export interface CalendarInitial {
  readonly initialWakeMinutes: number
  readonly initialSleepMinutes: number
  readonly initialUse24h: boolean
  readonly initialDayOverrides: CalendarDayOverrides
  readonly initialTtlDays: number | null
  readonly initialDefaultVisibility: Visibility
  /** Seeds the Shared toggles of new events and blocks (cybond-specs#8). */
  readonly initialShareDetailsByDefault: boolean
}

export function buildCalendarDraft(initial: CalendarInitial): CalendarDraft {
  const dayOverrides: Record<string, DayHours | null> = {}
  WEEKDAYS.forEach((_, index) => {
    const key = String(index)
    const override = initial.initialDayOverrides[key as keyof CalendarDayOverrides] ?? null
    // TimeInput has no 24:00; migrated 1440-minute rows clamp to 23:59.
    dayOverrides[key] = override
      ? { wake: override.wake, sleep: Math.min(override.sleep, MAX_DISPLAY_MINUTES) }
      : null
  })
  return {
    wake: initial.initialWakeMinutes,
    sleep: initial.initialSleepMinutes,
    use24h: initial.initialUse24h,
    dayOverrides,
    ttlEnabled: initial.initialTtlDays !== null,
    ttlDays: initial.initialTtlDays ?? DEFAULT_TTL_DAYS,
    defaultVisibility: initial.initialDefaultVisibility,
    shareDetailsByDefault: initial.initialShareDetailsByDefault,
  }
}

/** The `setCalendarWindow` input a draft saves as; also what dirtiness compares. */
export function toCalendarPayload(draft: CalendarDraft): UpdateWakeSleep {
  const dayOverrides: CalendarDayOverrides = {}
  WEEKDAYS.forEach((_, index) => {
    const key = String(index) as keyof CalendarDayOverrides
    const override = draft.dayOverrides[key]
    if (override) dayOverrides[key] = override
  })
  return {
    workingHoursStart: draft.wake,
    workingHoursEnd: draft.sleep,
    use24h: draft.use24h,
    dayOverrides,
    ttlDays: draft.ttlEnabled ? draft.ttlDays : null,
    defaultVisibility: draft.defaultVisibility,
    shareDetailsByDefault: draft.shareDetailsByDefault,
  }
}

interface CalendarSectionProps {
  readonly draft: CalendarDraft
  readonly onChange: (next: CalendarDraft) => void
}

export function CalendarSection({ draft, onChange }: CalendarSectionProps): React.JSX.Element {
  function update(patch: Partial<CalendarDraft>): void {
    onChange({ ...draft, ...patch })
  }

  function setDay(key: string, hours: DayHours | null): void {
    update({ dayOverrides: { ...draft.dayOverrides, [key]: hours } })
  }

  return (
    <SettingsSection id="calendar" title="Calendar">
      <div className="divide-border divide-y">
        <Row
          label="Day"
          htmlFor="day-hours"
          description="Wake to sleep"
          trailing={
            <TimeRangeInput
              id="day-hours"
              label="Day"
              startLabel="Wake"
              endLabel="Sleep"
              start={minutesToTimeString(draft.wake)}
              end={minutesToTimeString(draft.sleep)}
              onStartChange={(next) => update({ wake: timeStringToMinutes(next) })}
              onEndChange={(next) => update({ sleep: timeStringToMinutes(next) })}
              use24h={draft.use24h}
            />
          }
        />
        <Row
          label="Different hours on"
          trailing={
            <div
              role="group"
              aria-label="Different hours on"
              className="flex w-full max-w-80 flex-wrap justify-between sm:w-80"
            >
              {WEEKDAYS.map((day, index) => {
                const key = String(index)
                const pressed = draft.dayOverrides[key] != null
                return (
                  <button
                    key={key}
                    type="button"
                    aria-label={day}
                    aria-pressed={pressed}
                    onClick={() =>
                      setDay(key, pressed ? null : { wake: draft.wake, sleep: draft.sleep })
                    }
                    className="group flex h-11 min-w-11 items-center justify-center focus-visible:outline-none"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'group-focus-visible:ring-ring flex size-9 items-center justify-center rounded-full text-xs font-medium group-focus-visible:ring-2',
                        pressed
                          ? 'bg-primary text-primary-foreground'
                          : 'border-border text-foreground border',
                      )}
                    >
                      {day.slice(0, WEEKDAY_SHORT_LENGTH)}
                    </span>
                  </button>
                )
              })}
            </div>
          }
        />
        {WEEKDAYS.map((day, index) => {
          const key = String(index)
          const override = draft.dayOverrides[key]
          if (!override) return null
          const id = `day-${key}-hours`
          return (
            <Row
              key={key}
              label={day}
              htmlFor={id}
              trailing={
                <TimeRangeInput
                  id={id}
                  label={day}
                  startLabel="Wake"
                  endLabel="Sleep"
                  start={minutesToTimeString(override.wake)}
                  end={minutesToTimeString(override.sleep)}
                  onStartChange={(next) =>
                    setDay(key, { wake: timeStringToMinutes(next), sleep: override.sleep })
                  }
                  onEndChange={(next) =>
                    setDay(key, { wake: override.wake, sleep: timeStringToMinutes(next) })
                  }
                  use24h={draft.use24h}
                />
              }
            />
          )
        })}
        <Row
          label="24-hour time"
          htmlFor="use-24h"
          description="Display times as 14:00 instead of 2:00 PM."
          trailing={
            <Switch
              id="use-24h"
              checked={draft.use24h}
              onCheckedChange={(checked) => update({ use24h: checked })}
            />
          }
        />
        <Row
          label="Auto-delete events"
          htmlFor="ttl-enabled"
          description="Pending one-off events are deleted this many days after they end. Completed events are kept."
          trailing={
            <Switch
              id="ttl-enabled"
              checked={draft.ttlEnabled}
              onCheckedChange={(checked) => update({ ttlEnabled: checked })}
            />
          }
        />
        {draft.ttlEnabled && (
          <Row
            label="Delete after (days)"
            htmlFor="ttl-days"
            trailing={
              <NumberInput
                id="ttl-days"
                min={TTL_MIN_DAYS}
                max={TTL_MAX_DAYS}
                value={draft.ttlDays}
                onChange={(value) => update({ ttlDays: value })}
                className="w-32"
              />
            }
          />
        )}
        <Row
          label="Default visibility"
          htmlFor="default-visibility"
          description="New events start with this visibility"
          trailing={
            <Select
              value={draft.defaultVisibility}
              onValueChange={(value) => update({ defaultVisibility: value as Visibility })}
            >
              <SelectTrigger
                id="default-visibility"
                aria-label="Default visibility"
                className="w-44"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VISIBILITY_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <Row
          label="Share event details with people who can see the event"
          htmlFor="share-details-by-default"
          description="Location, description and detail blocks start hidden from other people unless this is on."
          descriptionId={SHARE_DETAILS_HELP_ID}
          trailing={
            <Switch
              id="share-details-by-default"
              aria-describedby={SHARE_DETAILS_HELP_ID}
              checked={draft.shareDetailsByDefault}
              onCheckedChange={(checked) => update({ shareDetailsByDefault: checked })}
            />
          }
        />
      </div>
    </SettingsSection>
  )
}
