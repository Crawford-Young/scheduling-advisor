import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { formatDayLabel } from '@/pure/days'

export interface DayTitleProps {
  /** YYYY-MM-DD. */
  readonly date: string
  /** "Today", or the weekday. */
  readonly title: string
  readonly subtitle: string
  /** A line sets a day apart from the one above. */
  readonly divided: boolean
}

/** The top of a day in a list of days. */
export function DayTitle({ date, title, subtitle, divided }: DayTitleProps): ReactElement {
  const day = formatDayLabel(date)

  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={day.startsWith(title) ? day : `${title}, ${day}`}
      className="flex-row flex-wrap items-baseline gap-x-2 border-border bg-background px-4 pb-1 pt-3"
      style={divided ? { borderTopWidth: 1 } : undefined}
    >
      <Text className="font-sans-bold text-[17px] leading-6 text-foreground">{title}</Text>
      <Text className="font-sans text-sm text-muted-foreground">{subtitle}</Text>
    </View>
  )
}
