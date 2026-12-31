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
import { isAwakeWindowValid } from '@/lib/first-run'
import { TimeRangeInput } from '@/components/ui-shims/time-range-input'
import type { CalendarDayOverrides, UpdateWakeSleep } from '@/lib/schemas/calendar-prefs'
import type { Visibility } from '@/lib/schemas/visibility'
import { VISIBILITY_OPTIONS } from '@/lib/visibility-options'
import {
  minutesToTimeString,
  timeStringToMinutes,
  windDownMinutes,
  windDownTime,
} from '@/lib/time-of-day'
import { DEFAULT_USER_TIME_ZONE } from '@/lib/stored-time-zone'
import { changedValues, settleFields } from '@/lib/field-changes'
import { SettingsSection } from './settings-section'

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const

const TTL_MIN_DAYS = 1
const TTL_MAX_DAYS = 365
const DEFAULT_TTL_DAYS = 30

const SHARE_DETAILS_HELP_ID = 'share-details-by-default-help'

/** A zone name as a person reads it: `America/New_York` shows as `America/New York`. */
function zoneLabel(zone: string): string {
  return zone.replaceAll('_', ' ')
}

export interface DayHours {
  readonly wake: number
  readonly sleep: number
}

/** Keyed '0' (Sunday) to '6'; null when the day uses the daily hours. */
export type DayOverrideState = Readonly<Record<string, DayHours | null>>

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
    dayOverrides[key] = initial.initialDayOverrides[key as keyof CalendarDayOverrides] ?? null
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

/** Every field a draft holds, as `saveCalendarPrefs` takes them. */
function toCalendarPayload(draft: CalendarDraft): Required<UpdateWakeSleep> {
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

/**
 * The `saveCalendarPrefs` input for the settings that differ between two
 * drafts, empty when none do. Default hours are one setting: wake and sleep go
 * together.
 */
export function changedCalendarPrefs(from: CalendarDraft, to: CalendarDraft): UpdateWakeSleep {
  const payload = toCalendarPayload(to)
  const changed = changedValues(toCalendarPayload(from), payload)
  if (changed.workingHoursStart === undefined && changed.workingHoursEnd === undefined) {
    return changed
  }
  const { workingHoursStart, workingHoursEnd } = payload
  return { ...changed, workingHoursStart, workingHoursEnd }
}

/**
 * Why a draft's hours can't be saved, naming the setting to change; null when
 * they can. The schema's own rule: sleep after wake, midnight at the latest.
 */
export function hoursProblem({ wake, sleep, dayOverrides }: CalendarDraft): string | null {
  const windows = [
    { name: 'Default hours', hours: { wake, sleep } },
    ...WEEKDAYS.map((name, index) => ({ name, hours: dayOverrides[String(index)] })),
  ]
  const wrong = windows.find(
    ({ hours }) => hours != null && !isAwakeWindowValid(hours.wake, hours.sleep),
  )
  return wrong === undefined
    ? null
    : `${wrong.name}: pick a Sleep time after Wake, midnight at the latest. Your calendar settings aren’t saved yet.`
}

/** `settleFields` for the calendar draft: auto-delete's switch and days are one setting. */
export function settleCalendarDraft(
  current: CalendarDraft,
  sent: CalendarDraft,
  stored: CalendarDraft,
): CalendarDraft {
  const settled = settleFields(current, sent, stored)
  const { ttlEnabled, ttlDays } = current
  return ttlEnabled === sent.ttlEnabled && ttlDays === sent.ttlDays
    ? settled
    : { ...settled, ttlEnabled, ttlDays }
}

interface CalendarSectionProps {
  readonly draft: CalendarDraft
  readonly onChange: (next: CalendarDraft) => void
  /** The stored `users.timezone` draft (#362), empty while unset; it saves through its own action. */
  readonly timeZone: string
  readonly timeZoneOptions: readonly string[]
  readonly onTimeZoneChange: (next: string) => void
}

export function CalendarSection({
  draft,
  onChange,
  timeZone,
  timeZoneOptions,
  onTimeZoneChange,
}: CalendarSectionProps): React.JSX.Element {
  function update(patch: Partial<CalendarDraft>): void {
    onChange({ ...draft, ...patch })
  }

  return (
    <SettingsSection id="calendar" title="Calendar">
      <div className="divide-border divide-y">
        <Row
          label="Time zone"
          htmlFor="time-zone"
          description="Connected apps read your days in this zone."
          trailing={
            <Select value={timeZone} onValueChange={onTimeZoneChange}>
              <SelectTrigger id="time-zone" aria-label="Time zone" className="w-44">
                {/* An unset zone is read as UTC, and shown so. */}
                <SelectValue placeholder={DEFAULT_USER_TIME_ZONE} />
              </SelectTrigger>
              <SelectContent className="max-h-[var(--radix-select-content-available-height)]">
                {timeZoneOptions.map((zone) => (
                  <SelectItem key={zone} value={zone}>
                    {zoneLabel(zone)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <Row
          label="Default hours"
          htmlFor="day-hours"
          description="Wake to sleep on days without an override"
          trailing={
            <TimeRangeInput
              id="day-hours"
              label="Default hours"
              startLabel="Wake"
              endLabel="Sleep"
              start={minutesToTimeString(draft.wake)}
              end={windDownTime(draft.sleep)}
              onStartChange={(next) => update({ wake: timeStringToMinutes(next) })}
              onEndChange={(next) => update({ sleep: windDownMinutes(next) })}
              use24h={draft.use24h}
            />
          }
        />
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
          description="A pending event with an end time is deleted this many days after it ends, unless it is tracked, fixed or an active goal's done event."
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
