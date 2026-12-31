import { useNavigation, useRouter } from 'expo-router'

/** Closes the caller's screen; a link can have opened it with none under it, and then `otherwise`. */
export function useLeave(otherwise: '/' | '/me' | '/friends'): () => void {
  const router = useRouter()
  const navigation = useNavigation()
  return () => {
    if (!router.canGoBack()) router.replace(otherwise)
    // Closes this one, also when it is not in front: a save can end late.
    else navigation.dispatch({ type: 'GO_BACK', target: navigation.getState()?.key })
  }
}
