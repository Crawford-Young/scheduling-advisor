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
      announce(reason)
    }
  }

  return { saving, failure, save: (request) => void run(request) }
}

/** Goes back, asking first when that would lose something; the same for Android's back button. */
export function useGuardedBack(hasEntries: boolean, onBack: () => void): () => void {
  const goBack = useCallback((): void => {
    if (!hasEntries) {
      onBack()
      return
    }
    Alert.alert('Leave without saving?', 'What you entered here will be lost.', [
      { text: 'Keep editing', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: onBack },
    ])
  }, [hasEntries, onBack])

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
