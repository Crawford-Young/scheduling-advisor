import type { ReactElement } from 'react'
import { View } from 'react-native'
import { formatTimeRange } from '@/pure/event-time'
import { ScreenHeader } from './ScreenHeader'
import type { SessionProps } from './types'

const FULL_PERCENT = 100

function timeText({
  event: { allDay, startAt, endAt },
  timeZone,
  use24h,
}: SessionHeaderProps): string | undefined {
  if (allDay) return 'All day'
  return startAt === null ? undefined : formatTimeRange(startAt, endAt, timeZone, use24h)
}

export interface SessionHeaderProps extends Pick<
  SessionProps,
  'event' | 'timeZone' | 'use24h' | 'onBack'
> {
  /** Null until it is known. */
  readonly progress: { readonly done: number; readonly total: number } | null
}

export function SessionHeader(props: SessionHeaderProps): ReactElement {
  const { event, progress, onBack } = props

  return (
    <View>
      <ScreenHeader title={event.title} subtitle={timeText(props)} onBack={onBack} />
      {progress === null ? null : (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel="Exercises done"
          accessibilityValue={{
            min: 0,
            max: progress.total,
            now: progress.done,
            text: `${progress.done} of ${progress.total}`,
          }}
          className="mx-4 h-1 overflow-hidden rounded-full bg-surface-raised"
        >
          <View
            testID="session-bar"
            className="h-1 rounded-full bg-accent-text"
            style={{ width: `${(progress.done / progress.total) * FULL_PERCENT}%` }}
          />
        </View>
      )}
    </View>
  )
}
