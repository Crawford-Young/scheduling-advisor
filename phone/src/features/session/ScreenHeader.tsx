import { createContext, useContext, type ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronLeft } from 'lucide-react-native'
import { Notice } from '@/components/StaleNotice'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 24

/** Whether a check-in of the event waits on this phone, which the header then says. */
export const Waits = createContext(false)

export interface ScreenHeaderProps {
  readonly title: string
  readonly subtitle?: string | undefined
  /** Without it there is no way back but the screen's own button. */
  readonly onBack?: (() => void) | undefined
}

/** The top of every screen of a session. */
export function ScreenHeader({ title, subtitle, onBack }: ScreenHeaderProps): ReactElement {
  const { color } = useTheme()
  const waits = useContext(Waits)

  return (
    <View className="min-h-14 flex-row items-center px-1.5 py-1">
      {onBack === undefined ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={onBack}
          className="items-center justify-center active:opacity-60"
          style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
        >
          <ChevronLeft size={ICON_SIZE} color={color('foreground')} />
        </Pressable>
      )}
      <View className={`flex-1 pr-2.5 ${onBack === undefined ? 'pl-2.5' : 'pl-1'}`}>
        <Text
          accessibilityRole="header"
          className="font-sans-semibold text-lg leading-6 tracking-[-0.18px] text-foreground"
        >
          {title}
        </Text>
        {subtitle === undefined ? null : (
          <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
            {subtitle}
          </Text>
        )}
        {waits ? <Notice text="Waiting to be sent" /> : null}
      </View>
    </View>
  )
}
