import type { ReactElement } from 'react'
import { Text, useWindowDimensions, View } from 'react-native'
import { Pin } from 'lucide-react-native'
import { restLabel, type RestRow } from '@/pure/today'
import { eventColor } from '@/theme/event-colors'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const TIME_WIDTH = 70
const PIN_SIZE = 16
/** Above this text size a time no longer fits its column, so it goes over the title. */
const MAX_COLUMN_SCALE = 1.3
/** "until 1:00 AM" wraps after "until", never inside the time. */
const BEFORE_PERIOD = / (?=[AP]M$)/
const NO_BREAK_SPACE = '\u00a0'

interface RowProps {
  readonly row: RestRow
}

function Row({ row }: RowProps): ReactElement {
  const { color, scheme } = useTheme()
  const { fontScale } = useWindowDimensions()
  const stacked = fontScale > MAX_COLUMN_SCALE
  const { event, timeText } = row

  const time = (
    <Text
      className="font-sans text-[13px] leading-[18px] text-muted-foreground"
      style={stacked ? undefined : { width: TIME_WIDTH * fontScale }}
    >
      {timeText.replace(BEFORE_PERIOD, NO_BREAK_SPACE)}
    </Text>
  )
  const bar = (
    <View
      testID="event-color"
      className={`w-1 rounded-full ${stacked ? 'self-stretch' : 'h-[26px]'}`}
      style={{ backgroundColor: eventColor(event, scheme) }}
    />
  )
  const title = (
    <Text className={`font-sans text-[15px] leading-5 text-foreground ${stacked ? '' : 'flex-1'}`}>
      {event.title}
    </Text>
  )

  return (
    <View
      accessible
      accessibilityLabel={restLabel(row)}
      className="flex-row items-center gap-3 px-4 py-1"
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      {stacked ? bar : null}
      <View
        testID="rest-text"
        className={`flex-1 ${stacked ? '' : 'items-center gap-3'}`}
        style={{ flexDirection: stacked ? 'column' : 'row' }}
      >
        {time}
        {stacked ? null : bar}
        {title}
      </View>
      {event.fixed ? <Pin size={PIN_SIZE} color={color('muted-foreground')} /> : null}
    </View>
  )
}

export interface RestOfDayProps {
  readonly rows: readonly RestRow[]
}

/** The day's events that are not habits. */
export function RestOfDay({ rows }: RestOfDayProps): ReactElement {
  return (
    <View className="pt-3.5">
      <Text
        accessibilityRole="header"
        className="px-4 font-sans-semibold text-[13px] leading-[18px] text-muted-foreground"
      >
        Rest of the day
      </Text>
      {rows.map((row) => (
        <Row key={row.event.id} row={row} />
      ))}
    </View>
  )
}
