import { useMemo, useState } from 'react'
import { PanResponder, type GestureResponderHandlers } from 'react-native'

/** A finger that went this far sideways is swiping, and no longer pressing an event. */
const CLAIM_DISTANCE = 12
/** And this far, it means it. */
const SWIPE_DISTANCE = 50
/** Sideways has to win clearly, or scrolling would turn pages. */
const SIDEWAYS_RATIO = 2

export interface Swipe {
  readonly handlers: GestureResponderHandlers
  /** Runs a press, unless it is only the end of a swipe. It stays the same. */
  readonly press: (run: () => void) => void
}

interface PressGuard extends Pick<Swipe, 'press'> {
  readonly begin: () => void
  readonly letGo: () => void
}

function makePressGuard(): PressGuard {
  let isSwipe = false
  return {
    begin: () => {
      isSwipe = true
    },
    letGo: () => {
      // The browser sends the click of a mouse that lets go right after this.
      setTimeout(() => {
        isSwipe = false
      })
    },
    press: (run) => {
      if (!isSwipe) run()
    },
  }
}

/** Calls back with 1 for a swipe to the left, which shows what comes next, and -1 to the right. */
export function useSwipe(onSwipe: (direction: 1 | -1) => void): Swipe {
  const [{ begin, letGo, press }] = useState(makePressGuard)
  const handlers = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_event, { dx, dy, numberActiveTouches }) =>
          numberActiveTouches === 1 &&
          Math.abs(dx) > CLAIM_DISTANCE &&
          Math.abs(dx) > SIDEWAYS_RATIO * Math.abs(dy),
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: begin,
        onPanResponderTerminate: letGo,
        onPanResponderRelease: (_event, { dx }) => {
          letGo()
          if (Math.abs(dx) >= SWIPE_DISTANCE) onSwipe(dx < 0 ? 1 : -1)
        },
      }).panHandlers,
    [onSwipe, begin, letGo],
  )
  return { handlers, press }
}
