import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Check, Repeat } from 'lucide-react-native'
import type { HabitRow } from '@/pure/habits'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 22

function Bars({ segments, filled }: { segments: number; filled: number }): ReactElement {
  return (
    <View className="flex-row gap-1">
      {Array.from({ length: segments }, (_, i) => (
        <View
          key={i}
          testID={i < filled ? 'bar-filled' : 'bar-empty'}
          className={`h-1.5 w-4 rounded-sm ${i < filled ? 'bg-accent-text' : 'bg-input'}`}
        />
      ))}
    </View>
  )
}

/** One habit, read as one sentence. It opens nothing. */
export function HabitRowView({ row }: { readonly row: HabitRow }): ReactElement {
  const { color } = useTheme()
  const Icon = row.met ? Check : Repeat
  const { text, segments, filled } = row.progress

  return (
    <View accessible accessibilityLabel={row.label} className="flex-row items-start gap-3 py-3">
      <View
        testID={row.met ? 'met' : 'unmet'}
        className={`h-12 w-12 items-center justify-center rounded-full border ${
          row.met ? 'border-accent bg-accent' : 'border-border bg-surface-raised'
        }`}
      >
        <Icon size={ICON_SIZE} color={color(row.met ? 'accent-foreground' : 'foreground')} />
      </View>
      <View className="flex-1 gap-1">
        <Text className="font-sans-semibold text-base text-foreground">{row.title}</Text>
        <View className="flex-row flex-wrap items-center gap-2">
          {segments === null ? null : <Bars segments={segments} filled={filled} />}
          <Text className="shrink font-sans text-sm text-muted-foreground">{text}</Text>
        </View>
        {row.nextText === null ? null : (
          <Text className="font-sans text-sm text-muted-foreground">{row.nextText}</Text>
        )}
      </View>
    </View>
  )
}
