import type { ReactElement } from 'react'
import { useRouter } from 'expo-router'
import { Button } from '@/components/Button'
import { NotHereYet } from '@/components/NotHereYet'

export function SessionScreen(): ReactElement {
  const router = useRouter()

  // A link can open a session with no screen under it.
  const goBack = (): void => (router.canGoBack() ? router.back() : router.replace('/'))

  return (
    <NotHereYet title="Session" line="The steps and timers of a session will show here.">
      <Button label="Go back" look="outline" onPress={goBack} />
    </NotHereYet>
  )
}
