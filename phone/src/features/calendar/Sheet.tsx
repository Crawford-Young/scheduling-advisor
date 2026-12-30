import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { KeyboardAvoidingView, PanResponder, Pressable, ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ScreenModal } from '@/components/ScreenModal'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'

/** A finger that pulled the sheet down this far wants it gone. */
const PULL_DISTANCE = 40
const BOTTOM_ROOM = 16
/** Long enough for an iPhone to have closed a modal that has no animation. */
const CLOSING_MS = 250

type SetBack = (onBack: (() => void) | null) => void

const Back = createContext<SetBack>(() => undefined)

/** What Android's back button and the Escape key do while this is on show in a `SheetHost`. */
export function useSheetBack(onBack: () => void): void {
  const setBack = useContext(Back)
  useEffect(() => {
    setBack(onBack)
    return () => setBack(null)
  }, [setBack, onBack])
}

export interface SheetHostProps {
  readonly children: ReactNode
}

/**
 * The one native modal of the calendar. What is in it changes, the modal stays: an iPhone that is
 * still closing one doesn't show the next. So what comes right after it was closed, like the answer
 * to a question, waits a moment. Null closes it.
 */
export function SheetHost({ children }: SheetHostProps): ReactElement | null {
  const [state, setState] = useState<'closed' | 'open' | 'closing'>('closed')
  if (state === 'closed' && children !== null) setState('open')
  if (state === 'open' && children === null) setState('closing')
  useEffect(() => {
    if (state !== 'closing') return
    const timer = setTimeout(() => setState('closed'), CLOSING_MS)
    return () => clearTimeout(timer)
  }, [state])
  const back = useRef<(() => void) | null>(null)
  const setBack = useMemo<SetBack>(
    () => (onBack) => {
      back.current = onBack
    },
    [],
  )

  if (state !== 'open') return null
  return (
    // No animation, so there is none to reduce.
    <ScreenModal
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={() => back.current?.()}
    >
      <Back value={setBack}>{children}</Back>
    </ScreenModal>
  )
}

export interface SheetProps {
  /** Its handle, a pull down, a tap beside it and the phone's back. */
  readonly onClose: () => void
  readonly children: ReactNode
}

/** From the bottom of the screen, over the keyboard, as tall as what is in it. In a `SheetHost`. */
export function Sheet({ onClose, children }: SheetProps): ReactElement {
  const insets = useSafeAreaInsets()
  useSheetBack(onClose)
  // It can come up under the second half of a double tap.
  const closeBeside = useNotAtOnce(onClose)
  const pull = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_event, { dx, dy }) => dy > Math.abs(dx) && dy > 0,
        onPanResponderRelease: (_event, { dy }) => {
          if (dy >= PULL_DISTANCE) onClose()
        },
      }).panHandlers,
    [onClose],
  )

  return (
    <KeyboardAvoidingView behavior="padding" className="flex-1 justify-end">
      <Pressable
        testID="sheet-backdrop"
        aria-hidden
        onPress={closeBeside}
        className="absolute inset-0"
      />
      <View
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        className="shrink rounded-t-2xl border border-b-0 border-border bg-surface"
        style={{ marginTop: insets.top, paddingBottom: Math.max(insets.bottom, BOTTOM_ROOM) }}
      >
        <View testID="sheet-handle" {...pull}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={onClose}
            className="items-center pt-2.5"
            style={{ minHeight: MIN_TOUCH_TARGET }}
          >
            <View className="h-1 w-9 rounded-full bg-input" />
          </Pressable>
        </View>
        <ScrollView
          className="shrink grow-0"
          contentContainerClassName="px-4 pb-1"
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  )
}
