import type { ReactElement } from 'react'
import { Pressable, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { X } from 'lucide-react-native'
import { ScreenModal } from '@/components/ScreenModal'
import { IconButton } from './IconButton'
import { MonthGrid } from './MonthGrid'

export interface MonthPickerProps {
  readonly date: string
  readonly today: string
  readonly onPick: (date: string) => void
  readonly onClose: () => void
}

/** A month from the top of the screen, opened at the month of the date. */
export function MonthPicker({ date, today, onPick, onClose }: MonthPickerProps): ReactElement {
  const insets = useSafeAreaInsets()

  return (
    // No animation, so there is none to reduce.
    <ScreenModal
      testID="month-picker"
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <Pressable
        testID="month-backdrop"
        aria-hidden
        onPress={onClose}
        className="absolute inset-0 bg-background/70"
      />
      <View
        accessibilityViewIsModal
        className="rounded-b-xl border-b border-border bg-background px-1.5 pb-3"
        style={{ paddingTop: insets.top }}
      >
        <MonthGrid date={date} today={today} onPick={onPick}>
          <IconButton label="Close" Icon={X} onPress={onClose} />
        </MonthGrid>
      </View>
    </ScreenModal>
  )
}
