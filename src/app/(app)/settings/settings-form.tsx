'use client'

import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  Label,
  NumberInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  TimeInput,
} from '@/lib/ui'
import { setCalendarWindow } from '@/server/actions/calendar-prefs'
import type { CalendarDayOverrides } from '@/lib/schemas/calendar-prefs'
import type { Visibility } from '@/lib/schemas/visibility'
import { MAX_DISPLAY_MINUTES } from '@/lib/calendar-windows'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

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

type DayOverrideState = Record<string, DayHours | null>

function buildInitialDayOverrideState(dayOverrides: CalendarDayOverrides): DayOverrideState {
  const state: DayOverrideState = {}
  DAY_LABELS.forEach((_, index) => {
    const key = String(index)
    const override = dayOverrides[key as keyof CalendarDayOverrides] ?? null
    state[key] = override
      ? { wake: override.wake, sleep: Math.min(override.sleep, MAX_DISPLAY_MINUTES) }
      : null
  })
  return state
}

interface SettingsFormProps {
  readonly initialWakeMinutes: number
  readonly initialSleepMinutes: number
  readonly initialUse24h: boolean
  readonly initialDayOverrides: CalendarDayOverrides
  readonly initialTtlDays: number | null
  readonly initialDefaultVisibility: Visibility
  /** Seeds the Shared toggles of new events and blocks (cybond-specs#8). */
  readonly initialShareDetailsByDefault: boolean
}

export function SettingsForm({
  initialWakeMinutes,
  initialSleepMinutes,
  initialUse24h,
  initialDayOverrides,
  initialTtlDays,
  initialDefaultVisibility,
  initialShareDetailsByDefault,
}: SettingsFormProps): React.JSX.Element {
  const router = useRouter()
  const [wakeMinutes, setWakeMinutes] = useState(initialWakeMinutes)
  const [sleepMinutes, setSleepMinutes] = useState(initialSleepMinutes)
  const [use24h, setUse24h] = useState(initialUse24h)
  const [dayOverrides, setDayOverrides] = useState<DayOverrideState>(() =>
    buildInitialDayOverrideState(initialDayOverrides),
  )
  const [ttlEnabled, setTtlEnabled] = useState(initialTtlDays !== null)
  const [ttlDays, setTtlDays] = useState(initialTtlDays ?? DEFAULT_TTL_DAYS)
  const [defaultVisibility, setDefaultVisibility] = useState<Visibility>(initialDefaultVisibility)
  const [shareDetailsByDefault, setShareDetailsByDefault] = useState(initialShareDetailsByDefault)
  const [calStatus, setCalStatus] = useState<'idle' | 'saved' | 'error'>('idle')
  const [isCalPending, startCalTransition] = useTransition()

  const initialDayOverrideState = buildInitialDayOverrideState(initialDayOverrides)
  const dayOverridesDirty = DAY_LABELS.some((_, index) => {
    const key = String(index)
    const current = dayOverrides[key] ?? null
    const initial = initialDayOverrideState[key] ?? null
    return current?.wake !== initial?.wake || current?.sleep !== initial?.sleep
  })
  const effectiveTtlDays = ttlEnabled ? ttlDays : null
  const calDirty =
    wakeMinutes !== initialWakeMinutes ||
    sleepMinutes !== initialSleepMinutes ||
    use24h !== initialUse24h ||
    effectiveTtlDays !== initialTtlDays ||
    defaultVisibility !== initialDefaultVisibility ||
    shareDetailsByDefault !== initialShareDetailsByDefault ||
    dayOverridesDirty

  function clearCalStatus(): void {
    setCalStatus('idle')
  }

  function handleCalSave(): void {
    startCalTransition(async () => {
      const activeDayOverrides: CalendarDayOverrides = {}
      DAY_LABELS.forEach((_, index) => {
        const key = String(index) as keyof CalendarDayOverrides
        const override = dayOverrides[key]
        if (override) {
          activeDayOverrides[key] = override
        }
      })

      const result = await setCalendarWindow({
        workingHoursStart: wakeMinutes,
        workingHoursEnd: sleepMinutes,
        use24h,
        dayOverrides: activeDayOverrides,
        ttlDays: effectiveTtlDays,
        defaultVisibility,
        shareDetailsByDefault,
      })
      if ('data' in result) {
        setCalStatus('saved')
        // Re-render the server props so the saved values become the new
        // initial ones and Save is no longer dirty. A refresh is a programmatic
        // navigation, so it runs inside a transition (experimental.viewTransition).
        React.startTransition(() => router.refresh())
      } else {
        setCalStatus('error')
      }
    })
  }

  return (
    <Card>
      <CardHeader>
        <h2 className={CARD_TITLE_CLASS}>Calendar</h2>
        <CardDescription>
          When your day starts and ends, and how events are cleaned up.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex flex-wrap gap-6">
          <div className="space-y-2">
            <Label htmlFor="wake-time">Wake</Label>
            <TimeInput
              id="wake-time"
              label="Wake"
              size="md"
              use24h={use24h}
              value={minutesToTimeString(wakeMinutes)}
              onChange={(next) => {
                setWakeMinutes(timeStringToMinutes(next))
                clearCalStatus()
              }}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="sleep-time">Sleep</Label>
            <TimeInput
              id="sleep-time"
              label="Sleep"
              size="md"
              use24h={use24h}
              value={minutesToTimeString(sleepMinutes)}
              onChange={(next) => {
                setSleepMinutes(timeStringToMinutes(next))
                clearCalStatus()
              }}
            />
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Switch
            id="use-24h"
            aria-label="24-hour time"
            checked={use24h}
            onCheckedChange={(checked) => {
              setUse24h(checked)
              clearCalStatus()
            }}
          />
          <div className="space-y-0.5">
            <Label htmlFor="use-24h">24-hour time</Label>
            <p className="text-muted-foreground text-xs">
              Display times as 14:00 instead of 2:00 PM.
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-foreground text-sm font-medium">Per-day overrides</h3>
            <p className="text-muted-foreground text-xs">
              Set different wake and sleep times for individual days.
            </p>
          </div>
          <div className="space-y-3">
            {DAY_LABELS.map((label, index) => {
              const key = String(index)
              const override = dayOverrides[key] ?? null
              const overrideSwitchId = `override-${key}`
              return (
                <div
                  key={key}
                  className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 sm:grid-cols-[auto_9rem_1fr] sm:gap-4"
                >
                  <Switch
                    id={overrideSwitchId}
                    aria-label={`Override ${label}`}
                    checked={override !== null}
                    onCheckedChange={(checked) => {
                      setDayOverrides((prev) => ({
                        ...prev,
                        [key]: checked ? { wake: wakeMinutes, sleep: sleepMinutes } : null,
                      }))
                      clearCalStatus()
                    }}
                  />
                  <Label htmlFor={overrideSwitchId} className="text-foreground text-sm">
                    {label}
                  </Label>
                  {override !== null && (
                    <div className="col-span-full flex flex-wrap gap-4 sm:col-span-1">
                      <TimeInput
                        id={`day-${key}-wake`}
                        label={`${label} wake`}
                        use24h={use24h}
                        value={minutesToTimeString(override.wake)}
                        onChange={(next) => {
                          setDayOverrides((prev) => ({
                            ...prev,
                            [key]: { wake: timeStringToMinutes(next), sleep: override.sleep },
                          }))
                          clearCalStatus()
                        }}
                      />
                      <TimeInput
                        id={`day-${key}-sleep`}
                        label={`${label} sleep`}
                        use24h={use24h}
                        value={minutesToTimeString(override.sleep)}
                        onChange={(next) => {
                          setDayOverrides((prev) => ({
                            ...prev,
                            [key]: { wake: override.wake, sleep: timeStringToMinutes(next) },
                          }))
                          clearCalStatus()
                        }}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <Switch
              id="ttl-enabled"
              aria-label="Auto-delete events"
              checked={ttlEnabled}
              onCheckedChange={(checked) => {
                setTtlEnabled(checked)
                clearCalStatus()
              }}
            />
            <div className="space-y-0.5">
              <Label htmlFor="ttl-enabled">Auto-delete events</Label>
              <p className="text-muted-foreground text-xs">
                Pending one-off events are deleted this many days after they end. Completed events
                are kept.
              </p>
            </div>
          </div>
          {ttlEnabled && (
            <div className="space-y-2">
              <Label htmlFor="ttl-days">Delete after (days)</Label>
              <NumberInput
                id="ttl-days"
                min={TTL_MIN_DAYS}
                max={TTL_MAX_DAYS}
                value={ttlDays}
                onChange={(value) => {
                  setTtlDays(value)
                  clearCalStatus()
                }}
                className="w-32"
              />
            </div>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="default-visibility">Default visibility</Label>
          <Select
            value={defaultVisibility}
            onValueChange={(value) => {
              setDefaultVisibility(value as Visibility)
              clearCalStatus()
            }}
          >
            <SelectTrigger id="default-visibility" aria-label="Default visibility" className="w-56">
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
          <p className="text-muted-foreground text-xs">New events start with this visibility</p>
        </div>

        <div className="flex items-center gap-3">
          <Switch
            id="share-details-by-default"
            aria-label="Share event details with people who can see the event"
            aria-describedby="share-details-by-default-help"
            checked={shareDetailsByDefault}
            onCheckedChange={(checked) => {
              setShareDetailsByDefault(checked)
              clearCalStatus()
            }}
          />
          <div className="space-y-0.5">
            <Label htmlFor="share-details-by-default">
              Share event details with people who can see the event
            </Label>
            <p id="share-details-by-default-help" className="text-muted-foreground text-xs">
              Location, description and detail blocks start hidden from other people unless this is
              on.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Button
            aria-label="Save calendar settings"
            onClick={handleCalSave}
            disabled={isCalPending || !calDirty}
          >
            {isCalPending ? 'Saving…' : 'Save'}
          </Button>
          {calStatus === 'error' && (
            <p role="alert" className="text-destructive-text text-xs">
              Could not save calendar settings — try again.
            </p>
          )}
          {/* Always mounted, so "saved" is an insertion a screen reader announces. */}
          <p role="status" className="text-success-text text-xs">
            {calStatus === 'saved' && 'Calendar saved.'}
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
