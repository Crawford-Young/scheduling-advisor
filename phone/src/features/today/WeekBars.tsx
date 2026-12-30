import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import type { WeekProgress } from '@/pure/week-progress'
import { useTheme } from '@/theme/useTheme'

export interface WeekBarsProps {
  readonly progress: WeekProgress
}

/** "1 of 3 this week", with a bar for each time where they fit. */
export function WeekBars({ progress }: WeekBarsProps): ReactElement {
  const { color } = useTheme()
  const { text, segments, filled } = progress

  return (
    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
      {segments === null ? null : (
        <View className="flex-row gap-1">
          {Array.from({ length: segments }, (_, index) => (
            <View
              key={index}
              testID="week-bar"
              className="h-1.5 w-4 rounded-full"
              style={{ backgroundColor: color(index < filled ? 'accent-text' : 'input') }}
            />
          ))}
        </View>
      )}
      <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">{text}</Text>
    </View>
  )
}
