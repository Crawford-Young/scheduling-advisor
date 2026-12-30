import type { ReactElement } from 'react'
import { Text } from 'react-native'

/** Under an event whose check-in the server doesn't have yet. */
export function WaitingMark(): ReactElement {
  return (
    <Text className="font-sans text-[13px] leading-[18px] text-muted-foreground">
      Waiting to be sent
    </Text>
  )
}
