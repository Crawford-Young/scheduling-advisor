import type { ReactElement, ReactNode } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

export interface NotHereYetProps {
  readonly title: string
  readonly line: string
  readonly children?: ReactNode
}

/** A tab that has nothing to show yet. */
export function NotHereYet({ title, line, children }: NotHereYetProps): ReactElement {
  const insets = useSafeAreaInsets()

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="grow px-4 pb-4"
      contentContainerStyle={{ paddingTop: insets.top }}
    >
      <Text
        accessibilityRole="header"
        className="pt-3 font-sans-bold text-[22px] leading-[30px] tracking-[-0.44px] text-foreground"
      >
        {title}
      </Text>
      <View className="flex-1 items-center justify-center gap-2">
        <Text className="font-sans-semibold text-lg text-foreground">Not here yet</Text>
        <Text className="text-center font-sans text-base text-muted-foreground">{line}</Text>
        {children}
      </View>
    </ScrollView>
  )
}
