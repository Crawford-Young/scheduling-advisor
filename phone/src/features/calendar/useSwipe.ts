import { useMemo } from 'react'
import { PanResponder, type GestureResponderHandlers } from 'react-native'

/** A finger that went this far sideways is swiping, and no longer pressing an event. */
const CLAIM_DISTANCE = 12
/** And this far, it means it. */
const SWIPE_DISTANCE = 50
/** Sideways has to win clearly, or scrolling would turn pages. */
const SIDEWAYS_RATIO = 2

/** Calls back with 1 for a swipe to the left, which shows what comes next, and -1 to the right. */
export function useSwipe(onSwipe: (direction: 1 | -1) => void): GestureResponderHandlers {
  return useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_event, { dx, dy, numberActiveTouches }) =>
          numberActiveTouches === 1 &&
          Math.abs(dx) > CLAIM_DISTANCE &&
          Math.abs(dx) > SIDEWAYS_RATIO * Math.abs(dy),
        onPanResponderTerminationRequest: () => false,
        onPanResponderRelease: (_event, { dx }) => {
          if (Math.abs(dx) >= SWIPE_DISTANCE) onSwipe(dx < 0 ? 1 : -1)
        },
      }).panHandlers,
    [onSwipe],
  )
}
