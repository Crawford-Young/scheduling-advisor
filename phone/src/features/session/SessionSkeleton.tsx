import type { ReactElement } from 'react'
import { View } from 'react-native'

const ROWS = 4

/** The shape of the exercises, still: nothing here moves. */
export function SessionSkeleton(): ReactElement {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading your session"
      className="gap-5 px-4 pt-5"
    >
      {Array.from({ length: ROWS }, (_, index) => (
        <View key={index} className="h-12 rounded-lg bg-surface-raised" />
      ))}
    </View>
  )
}
