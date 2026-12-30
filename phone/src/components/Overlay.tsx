import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  type ComponentRef,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { AccessibilityInfo, BackHandler, Keyboard, Text, View } from 'react-native'
import { create } from 'zustand'

/** How many are up. */
const useOverlays = create<number>(() => 0)

/** For what listens to Android's back: under an overlay the press is not for it. */
export const isCovered = (): boolean => useOverlays.getState() > 0

const TitleRef = createContext<RefObject<ComponentRef<typeof Text> | null> | null>(null)

interface TitleProps {
  readonly className: string
  readonly children: string
}

/** The title of a screen. In an overlay it is where the screen reader goes first. */
export function Title({ className, children }: TitleProps): ReactElement {
  return (
    <Text ref={useContext(TitleRef)} accessibilityRole="header" className={className}>
      {children}
    </Text>
  )
}

/** The screens an overlay can come over. */
export function UnderOverlays({ children }: { readonly children: ReactNode }): ReactElement {
  const covered = useOverlays((count) => count > 0)
  return (
    <View aria-hidden={covered} className="flex-1">
      {children}
    </View>
  )
}

export interface OverlayProps {
  /** Android's back button. */
  readonly onBack: () => void
  /** With a `Title` in it. */
  readonly children: ReactNode
}

/**
 * Over every screen, beside `UnderOverlays`. Not a native `Modal`: an iPhone that is still closing
 * one doesn't show the next, and never tries again.
 */
export function Overlay({ onBack, children }: OverlayProps): ReactElement {
  const title = useRef<ComponentRef<typeof Text>>(null)
  const back = useEffectEvent(onBack)

  useEffect(() => {
    useOverlays.setState((count) => count + 1)
    Keyboard.dismiss()
    if (title.current !== null) AccessibilityInfo.sendAccessibilityEvent(title.current, 'focus')
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back()
      return true
    })
    return () => {
      subscription.remove()
      useOverlays.setState((count) => count - 1)
    }
  }, [])

  return (
    <View accessibilityViewIsModal className="absolute inset-0">
      <TitleRef value={title}>{children}</TitleRef>
    </View>
  )
}
