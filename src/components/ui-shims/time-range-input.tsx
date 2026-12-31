'use client'

import * as React from 'react'
import { Button, Label, Popover, PopoverContent, PopoverTrigger, TimeInput } from '@/lib/ui'

// App-side shim until the library ships a compact time-range control
// (Crawford-Young/component-library#249); delete it when that lands.

const HOURS_PER_DAY = 24
const HOURS_PER_HALF_DAY = 12
const NOON_HOUR = 12

/** Formats an 'HH:MM' time as "9:05 AM" or, in 24-hour time, "09:05". */
export function formatTimeOfDay(value: string, use24h: boolean): string {
  if (use24h) return value
  const [hourStr = '0', minute = '00'] = value.split(':')
  // '24:00', the end of a day, is midnight.
  const hour = Number(hourStr) % HOURS_PER_DAY
  const suffix = hour < NOON_HOUR ? 'AM' : 'PM'
  const displayHour = hour % HOURS_PER_HALF_DAY || HOURS_PER_HALF_DAY
  return `${displayHour}:${minute} ${suffix}`
}

interface TimeRangeInputProps {
  readonly id: string
  /** Names the range; the trigger reads "<label>, <range>". */
  readonly label: string
  readonly startLabel: string
  readonly endLabel: string
  /** 'HH:MM' */
  readonly start: string
  /** 'HH:MM' */
  readonly end: string
  readonly onStartChange: (value: string) => void
  readonly onEndChange: (value: string) => void
  readonly use24h: boolean
}

/**
 * A compact button showing a time range; pressing it opens a popover with a
 * start and an end time editor, so a settings row never has to fit two
 * full-size time inputs side by side.
 */
export function TimeRangeInput({
  id,
  label,
  startLabel,
  endLabel,
  start,
  end,
  onStartChange,
  onEndChange,
  use24h,
}: TimeRangeInputProps): React.JSX.Element {
  const display = `${formatTimeOfDay(start, use24h)} – ${formatTimeOfDay(end, use24h)}`
  const startId = `${id}-start`
  const endId = `${id}-end`
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          id={id}
          size="lg"
          variant="outline"
          aria-label={`${label}, ${display}`}
          className="max-[20rem]:h-auto max-[20rem]:min-h-12 max-[20rem]:whitespace-normal"
        >
          {display}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} className="w-auto space-y-4">
        <div className="space-y-2">
          <Label htmlFor={startId}>{startLabel}</Label>
          <TimeInput
            id={startId}
            label={startLabel}
            size="md"
            use24h={use24h}
            value={start}
            onChange={onStartChange}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={endId}>{endLabel}</Label>
          <TimeInput
            id={endId}
            label={endLabel}
            size="md"
            use24h={use24h}
            value={end}
            onChange={onEndChange}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
