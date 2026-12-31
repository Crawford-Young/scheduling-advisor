import type { ReactElement } from 'react'
import { Text } from 'react-native'

/** Says beside a screen's title that what it shows is made up. */
export function DemoBadge(): ReactElement {
  return (
    <Text className="rounded-full border border-border px-1.5 py-0.5 font-sans-medium text-xs text-muted-foreground">
      Demo
    </Text>
  )
}
