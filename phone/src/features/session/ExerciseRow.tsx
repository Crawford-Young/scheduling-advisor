import { memo } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { ExerciseDiagram } from '@/components/ExerciseDiagram'
import { formatDose } from '@/pure/format-dose'
import type { PlanItem } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'

const THUMBNAIL_SIZE = 48
const CHECK_SIZE = 16

export interface ExerciseRowProps {
  readonly item: PlanItem
  readonly isDone: boolean
  readonly onOpen: (itemId: string) => void
}

/** A closed exercise; pressing it opens it. Kept as it is while a timer ticks beside it. */
export const ExerciseRow = memo(function ExerciseRow({ item, isDone, onOpen }: ExerciseRowProps) {
  const { color } = useTheme()
  const dose = formatDose(item.dose)

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.name}, ${dose}, ${isDone ? 'done' : 'not done'}`}
      onPress={() => onOpen(item.id)}
      className="min-h-[68px] flex-row items-center gap-3 border-b border-border px-4 py-2.5 active:bg-surface"
    >
      <ExerciseDiagram diagram={item.diagram ?? null} size={THUMBNAIL_SIZE} />
      <View className="flex-1">
        <Text className="font-sans-semibold text-[15px] leading-5 text-foreground">
          {item.name}
        </Text>
        <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">{dose}</Text>
      </View>
      <View
        className={`h-7 w-7 items-center justify-center rounded-full ${
          isDone ? 'bg-accent' : 'border-2 border-input'
        }`}
      >
        {isDone ? <Check size={CHECK_SIZE} color={color('accent-foreground')} /> : null}
      </View>
    </Pressable>
  )
})
