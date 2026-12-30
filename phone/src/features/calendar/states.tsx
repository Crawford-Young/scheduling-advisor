import type { ReactElement } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { Button } from '@/components/Button'

const SKELETON_BLOCKS = ['h-14', 'h-24', 'h-12', 'h-20'] as const

/** Still shapes over the empty grid or list: nothing here moves. */
export function Loading({ gutter }: { readonly gutter: number }): ReactElement {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading your calendar"
      className="absolute inset-0 gap-6 overflow-hidden pr-4 pt-6"
      style={{ paddingLeft: gutter, pointerEvents: 'none' }}
    >
      {SKELETON_BLOCKS.map((height) => (
        <View key={height} className={`rounded-md bg-surface-raised ${height}`} />
      ))}
    </View>
  )
}

const NOT_LOADED = {
  offline: "You're offline. These days need a connection to load.",
  failed: 'Your calendar did not load. Check your connection.',
} as const

export interface LoadFailedProps {
  readonly reason: keyof typeof NOT_LOADED
  readonly retry: () => void
}

export function LoadFailed({ reason, retry }: LoadFailedProps): ReactElement {
  return (
    <ScrollView className="flex-1" contentContainerClassName="items-start gap-4 px-4 pt-6">
      <Text accessibilityLiveRegion="polite" className="font-sans text-base text-foreground">
        {NOT_LOADED[reason]}
      </Text>
      <Button label="Try again" onPress={retry} />
    </ScrollView>
  )
}
