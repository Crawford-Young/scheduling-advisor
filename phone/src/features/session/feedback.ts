// What a running session does beside the screen: a buzz and the screen reader.
import { AccessibilityInfo } from 'react-native'
import * as Haptics from 'expo-haptics'
import type { Buzz } from './run-step'

const FEEL: Readonly<Record<Buzz, () => Promise<void>>> = {
  change: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy),
  end: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
}

/** Never fails: some phones cannot buzz, and some people turn it off. */
export function buzz(kind: Buzz): void {
  const feel = async (): Promise<void> => FEEL[kind]()
  feel().catch(() => undefined)
}

export function say(text: string): void {
  AccessibilityInfo.announceForAccessibilityWithOptions(text, { queue: true })
}
