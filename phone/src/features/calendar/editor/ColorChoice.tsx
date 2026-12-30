import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { EVENT_COLORS } from '@/theme/event-colors'
import { MIN_TOUCH_TARGET, rgb } from '@/theme/tokens'
import { ON_EVENT } from '../event-look'

const CHECK_SIZE = 18

const nameOf = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1)

export interface ColorChoiceProps {
  /** By name; null is the default one. */
  readonly color: string | null
  readonly onChange: (color: string | null) => void
}

export function ColorChoice({ color, onChange }: ColorChoiceProps): ReactElement {
  const chosen = color ?? 'default'

  return (
    <View className="gap-1.5">
      <Text className="font-sans-medium text-[13px] leading-[18px] text-foreground">
        {`Color: ${nameOf(chosen)}`}
      </Text>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel="Color"
        className="-ml-1.5 flex-row flex-wrap"
      >
        {Object.entries(EVENT_COLORS).map(([name, triplet]) => (
          <Pressable
            key={name}
            accessibilityRole="radio"
            accessibilityLabel={nameOf(name)}
            accessibilityState={{ checked: name === chosen }}
            onPress={() => onChange(name === 'default' ? null : name)}
            className="items-center justify-center active:opacity-80"
            style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
          >
            <View
              className="h-8 w-8 items-center justify-center rounded-full"
              style={{ backgroundColor: rgb(triplet) }}
            >
              {name === chosen ? <Check size={CHECK_SIZE} color={rgb(ON_EVENT)} /> : null}
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  )
}
