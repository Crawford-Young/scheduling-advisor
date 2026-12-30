import type { ComponentRef, ReactElement, ReactNode, Ref } from 'react'
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { ChevronLeft } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const BACK_ICON_SIZE = 24
const FOOTER_PADDING = 12
const BUTTON_HEIGHT = 48

export interface BigButtonProps {
  readonly label: string
  readonly disabled?: boolean
  readonly onPress: () => void
}

/** The one thing to do on a screen, across its whole width. */
export function BigButton({ label, disabled = false, onPress }: BigButtonProps): ReactElement {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      className={`items-center justify-center rounded-lg bg-accent px-5 py-2 active:opacity-80 ${
        disabled ? 'opacity-60' : ''
      }`}
      style={{ minHeight: BUTTON_HEIGHT }}
    >
      <Text className="text-center font-sans-semibold text-base text-accent-foreground">
        {label}
      </Text>
    </Pressable>
  )
}

/** What went wrong, in the colour for it. */
export function Problem({ text }: { readonly text: string }): ReactElement {
  return <Text className="font-sans text-sm text-destructive-text">{text}</Text>
}

/** What scrolls the entries to a problem. */
export type Scroller = ComponentRef<typeof ScrollView>

export interface CheckInScreenProps {
  readonly heading: string
  readonly subtitle?: string | undefined
  readonly onBack?: () => void
  readonly scrollRef?: Ref<Scroller>
  readonly children: ReactNode
  /** Always in reach at the bottom. */
  readonly footer: ReactNode
}

/** A title, what scrolls under it, and a bar at the bottom. The keyboard covers no field. */
export function CheckInScreen({
  heading,
  subtitle,
  onBack,
  scrollRef,
  children,
  footer,
}: CheckInScreenProps): ReactElement {
  const insets = useSafeAreaInsets()
  const { color } = useTheme()

  return (
    <KeyboardAvoidingView
      // An iPhone's scroll view makes room by itself; two of them would leave a gap.
      enabled={Platform.OS === 'android'}
      behavior="padding"
      className="flex-1 bg-background"
      style={{ paddingTop: insets.top }}
    >
      <View className="flex-row items-center gap-2 px-4 py-2">
        {onBack === undefined ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            onPress={onBack}
            className="-ml-2.5 items-center justify-center active:opacity-60"
            style={{ width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET }}
          >
            <ChevronLeft size={BACK_ICON_SIZE} color={color('foreground')} />
          </Pressable>
        )}
        <View className="flex-1">
          <Text accessibilityRole="header" className="font-sans-semibold text-lg text-foreground">
            {heading}
          </Text>
          {subtitle === undefined ? null : (
            <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
              {subtitle}
            </Text>
          )}
        </View>
      </View>
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName="px-4 pb-6"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        {children}
      </ScrollView>
      <View
        className="gap-2 border-t border-border px-4"
        style={{
          borderTopWidth: StyleSheet.hairlineWidth,
          paddingTop: FOOTER_PADDING,
          paddingBottom: insets.bottom + FOOTER_PADDING,
        }}
      >
        {footer}
      </View>
    </KeyboardAvoidingView>
  )
}

export function SectionTitle({ text }: { readonly text: string }): ReactElement {
  return (
    <Text
      accessibilityRole="header"
      className="pb-2 pt-4 font-sans-semibold text-[15px] text-foreground"
    >
      {text}
    </Text>
  )
}
