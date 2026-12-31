import { useEffect, type ReactElement } from 'react'
import { AccessibilityInfo, Platform, Text } from 'react-native'

export interface AnnouncedProps {
  readonly text: string
  readonly className: string
}

/** A line a screen reader says when it appears or changes. */
export function Announced({ text, className }: AnnouncedProps): ReactElement {
  useEffect(() => {
    // Android says it from the live region below; iOS has none.
    if (Platform.OS !== 'ios') return
    // After what is being said, and not over it: several lines can come up at once.
    AccessibilityInfo.announceForAccessibilityWithOptions(text, { queue: true })
  }, [text])

  return (
    <Text accessibilityLiveRegion="polite" className={className}>
      {text}
    </Text>
  )
}
