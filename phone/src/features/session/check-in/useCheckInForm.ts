import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react'
import { AccessibilityInfo, Alert, BackHandler, Platform } from 'react-native'
import { isCovered } from '@/components/Overlay'

const FAILED = "This phone couldn't save it. What you entered is still here. Try again."

/** Whether the session is the screen in front, and not under another one. */
export const InFront = createContext(true)

/** Says a problem aloud: it may be off the screen when it comes up. */
export function announce(text: string): void {
  AccessibilityInfo.announceForAccessibility(text)
}

export interface SaveOnce<Request> {
  readonly saving: boolean
  readonly failure: string | null
  readonly save: (request: Request) => void
}

/**
 * Saves one request at a time. It stays locked once the save worked, because the screen is about
 * to close and a late second tap must not check in twice; only a failed save opens it again.
 */
export function useSaveOnce<Request>(
  onSave: (request: Request) => Promise<void>,
): SaveOnce<Request> {
  // A ref, since two taps can come before the button is drawn as disabled.
  const locked = useRef(false)
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = true
    return () => {
      isShown.current = false
    }
  }, [])
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const run = async (request: Request): Promise<void> => {
    if (locked.current) return
    locked.current = true
    setSaving(true)
    setFailure(null)
    try {
      await onSave(request)
    } catch {
      locked.current = false
      setSaving(false)
      setFailure(FAILED)
      if (isShown.current) announce(FAILED)
      // Left while it was on its way: there is nothing here to try again.
      else Alert.alert('Check-in not saved', "This phone couldn't save it. Open the event again.")
    }
  }

  return { saving, failure, save: (request) => void run(request) }
}

export interface GuardedBackOptions {
  readonly hasEntries: boolean
  /** A save is on its way. */
  readonly saving: boolean
  readonly onBack: () => void
}

/** Goes back, asking first when that would lose something; the same for Android's back button. */
export function useGuardedBack({ hasEntries, saving, onBack }: GuardedBackOptions): () => void {
  // What "Leave" does by the time it is pressed: the save may have ended under the question.
  const leave = useRef<(() => void) | null>(null)
  const goBack = useCallback((): void => {
    if (saving) {
      Alert.alert(
        'Still saving',
        "Your check-in is on its way. If you leave now, you won't see whether it was saved.",
        [
          { text: 'Wait', style: 'cancel' },
          { text: 'Leave', style: 'destructive', onPress: () => leave.current?.() },
        ],
      )
      return
    }
    if (!hasEntries) {
      onBack()
      return
    }
    Alert.alert('Leave without saving?', 'What you entered here will be lost.', [
      { text: 'Keep editing', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: onBack },
    ])
  }, [hasEntries, saving, onBack])

  useEffect(() => {
    leave.current = saving ? onBack : goBack
    return () => {
      leave.current = null
    }
  }, [goBack, onBack, saving])

  // Listens once: the last one that listens is asked first, and an overlay may have come since.
  const isInFront = useContext(InFront)
  const onAndroidBack = useEffectEvent((): boolean => {
    // This form opened under an overlay or a second session, which is asked next.
    if (isCovered() || !isInFront) return false
    goBack()
    return true
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => onAndroidBack())
    return () => subscription.remove()
  }, [])

  return goBack
}
