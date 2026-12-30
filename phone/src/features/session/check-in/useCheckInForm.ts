import { useCallback, useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, Alert, BackHandler, Platform } from 'react-native'

const FAILED = "This phone couldn't save it. What you entered is still here. Try again."

/** Thrown by `onSave` to say why, in words for the person. */
export class NotSaved extends Error {}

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
    } catch (error) {
      const reason = error instanceof NotSaved ? error.message : FAILED
      locked.current = false
      setSaving(false)
      setFailure(reason)
      // Left while it was on its way: there is nothing here to try again.
      if (isShown.current) announce(reason)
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

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goBack()
      return true
    })
    return () => subscription.remove()
  }, [goBack])

  return goBack
}
