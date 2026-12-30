import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronRight } from 'lucide-react-native'
import { formatItemCount } from '@/pure/format-dose'
import type { PlanRoute } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 20

export interface RoutePickerProps {
  readonly routes: readonly PlanRoute[]
  readonly onPick: (routeId: string) => void
}

export function RoutePicker({ routes, onPick }: RoutePickerProps): ReactElement {
  const { color } = useTheme()

  return (
    <View className="gap-3 px-4 pt-4">
      <Text
        accessibilityRole="header"
        className="font-sans-semibold text-[15px] leading-5 text-foreground"
      >
        Which version today?
      </Text>
      {routes.map(({ id, name, items }) => (
        <Pressable
          key={id}
          accessibilityRole="button"
          accessibilityLabel={`${name}, ${formatItemCount(items.length)}`}
          onPress={() => onPick(id)}
          className="min-h-[68px] flex-row items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-3 active:opacity-80"
        >
          <View className="flex-1">
            <Text className="font-sans-semibold text-base leading-[22px] text-foreground">
              {name}
            </Text>
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {formatItemCount(items.length)}
            </Text>
          </View>
          <ChevronRight size={ICON_SIZE} color={color('muted-foreground')} />
        </Pressable>
      ))}
    </View>
  )
}
