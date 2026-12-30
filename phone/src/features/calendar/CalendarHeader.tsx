import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { CalendarCheck, ChevronDown, ChevronLeft, ChevronRight, Plus } from 'lucide-react-native'
import { DemoBadge } from '@/components/DemoBadge'
import { monthLabel, monthTitle, stepName, type CalendarViewName } from '@/pure/calendar'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { IconButton } from './IconButton'

const CHEVRON_SIZE = 20

export interface CalendarHeaderProps {
  readonly view: CalendarViewName
  readonly date: string
  readonly today: string
  readonly onPickDate: () => void
  readonly onStep: (direction: 1 | -1) => void
  readonly onToday: () => void
  readonly onAdd: () => void
  readonly demo: boolean
}

/** The month, which opens the picker, and the steps. With large text the steps take a new row. */
export function CalendarHeader(props: CalendarHeaderProps): ReactElement {
  const { view, date, today, onPickDate, onStep, onToday, onAdd } = props
  const { color } = useTheme()

  return (
    <View className="flex-row flex-wrap items-center pb-1 pl-4 pr-2 pt-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${monthLabel(date)}, choose a date`}
        onPress={onPickDate}
        className="flex-row items-center gap-1 pr-2 active:opacity-80"
        style={{ minHeight: MIN_TOUCH_TARGET }}
      >
        <Text className="font-sans-bold text-[22px] leading-[30px] tracking-[-0.44px] text-foreground">
          {monthTitle(date, today)}
        </Text>
        <ChevronDown size={CHEVRON_SIZE} color={color('foreground')} />
      </Pressable>
      {props.demo ? <DemoBadge /> : null}
      <View className="ml-auto flex-row">
        <IconButton
          label={`Previous ${stepName(view)}`}
          Icon={ChevronLeft}
          onPress={() => onStep(-1)}
        />
        <IconButton
          label={`Next ${stepName(view)}`}
          Icon={ChevronRight}
          onPress={() => onStep(1)}
        />
        <IconButton label="Today" Icon={CalendarCheck} onPress={onToday} />
        <IconButton label="Add event" Icon={Plus} onPress={onAdd} />
      </View>
    </View>
  )
}
