import type { ComponentRef, ReactElement, ReactNode, Ref } from 'react'
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ScreenHeader } from '../ScreenHeader'

const FOOTER_PADDING = 12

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

  return (
    <KeyboardAvoidingView
      // An iPhone's scroll view makes room by itself; two of them would leave a gap.
      enabled={Platform.OS === 'android'}
      behavior="padding"
      className="flex-1 bg-background"
      style={{ paddingTop: insets.top }}
    >
      <ScreenHeader title={heading} subtitle={subtitle} onBack={onBack} />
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
