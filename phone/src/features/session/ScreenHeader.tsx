import { createContext, useContext, useEffect, type ReactElement } from 'react'
import { AccessibilityInfo, Pressable, Text, View } from 'react-native'
import { useGlobalSearchParams } from 'expo-router'
import { ChevronLeft } from 'lucide-react-native'
import { Title } from '@/components/Overlay'
import { useWaitingEvents } from '@/data/useWaitingCheckIns'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const ICON_SIZE = 24
/** Said aloud by `SayWaiting`, not here: each screen of a session has its own header. */
const WAITING_TEXT = 'Waiting to be sent'

/** Whether a check-in of the event waits on this phone, which the header then says. */
export const Waits = createContext(false)

/** Says once that a check-in of the open event waits, however many headers show it. */
export function SayWaiting(): null {
  const { eventId = '' } = useGlobalSearchParams<{ eventId?: string }>()
  const waits = useWaitingEvents().has(eventId)
  useEffect(() => {
    if (waits) AccessibilityInfo.announceForAccessibility(WAITING_TEXT)
  }, [eventId, waits])
  return null
}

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
        <Title className="font-sans-semibold text-lg leading-6 tracking-[-0.18px] text-foreground">
          {title}
        </Title>
        {subtitle === undefined ? null : (
          <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
            {subtitle}
          </Text>
        )}
        {waits ? (
          <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
            {WAITING_TEXT}
          </Text>
        ) : null}
      </View>
    </View>
  )
}
