import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronLeft } from 'lucide-react-native'
import { formatTimeRange } from '@/pure/event-time'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import type { SessionProps } from './types'

const ICON_SIZE = 24
const FULL_PERCENT = 100

function timeText({
  event: { allDay, startAt, endAt },
  timeZone,
  use24h,
}: SessionHeaderProps): string | null {
  if (allDay) return 'All day'
  return startAt === null ? null : formatTimeRange(startAt, endAt, timeZone, use24h)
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
  const { color } = useTheme()
  const time = timeText(props)

  return (
    <View>
      <View className="min-h-14 flex-row items-center px-1.5 py-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={onBack}
          className="items-center justify-center active:opacity-60"
          style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
        >
          <ChevronLeft size={ICON_SIZE} color={color('foreground')} />
        </Pressable>
        <View className="flex-1 pl-1 pr-2.5">
          <Text
            accessibilityRole="header"
            className="font-sans-semibold text-lg leading-6 tracking-[-0.18px] text-foreground"
          >
            {event.title}
          </Text>
          {time === null ? null : (
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {time}
            </Text>
          )}
        </View>
      </View>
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
            className="h-1 rounded-full bg-accent-text"
            style={{ width: `${(progress.done / progress.total) * FULL_PERCENT}%` }}
          />
        </View>
      )}
    </View>
  )
}
