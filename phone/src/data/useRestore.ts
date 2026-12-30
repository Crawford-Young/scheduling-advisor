import { useEffect } from 'react'
import { AppState } from 'react-native'

import { useSession } from './session-store'

const TRIES = 3
const TRY_AGAIN_MS = 1_000

/**
 * Finds out who is signed in, and tries again while the keychain is locked. True once that did not
 * help: then the person has to do something. It still tries when they come back to the app.
 */
export function useRestore(): boolean {
  const { mode, unreadable, restore } = useSession()
  const starting = mode === 'starting'
  const gaveUp = unreadable >= TRIES

  useEffect(() => void restore(), [restore])

  useEffect(() => {
    if (!starting) return
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') void restore()
    })
    return () => app.remove()
  }, [starting, restore])

  useEffect(() => {
    if (!starting || unreadable === 0 || gaveUp) return
    const timer = setTimeout(() => {
      // In the background the phone may well be locked. Coming back tries again.
      if (AppState.currentState === 'active') void restore()
    }, TRY_AGAIN_MS)
    return () => clearTimeout(timer)
  }, [starting, unreadable, gaveUp, restore])

  return starting && gaveUp
}
