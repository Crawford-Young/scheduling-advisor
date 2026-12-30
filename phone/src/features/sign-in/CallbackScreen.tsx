import { useEffect, useState, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { clearInitialURL, useLinkingURL } from 'expo-linking'
import { useRouter } from 'expo-router'

import { useSession } from '@/data/session-store'

/** Where the browser's answer arrives when the phone hands it to the app as a link. */
export function CallbackScreen(): ReactElement {
  const router = useRouter()
  const link = useLinkingURL()
  const { mode, signingIn, completeFromLink } = useSession()
  const [done, setDone] = useState(false)

  useEffect(() => {
    // The phone keeps the last link, and this one is good for a single use.
    clearInitialURL()
    void (async () => {
      if (link !== null) await completeFromLink(link)
      setDone(true)
    })()
  }, [link, completeFromLink])

  useEffect(() => {
    // The browser may have brought the same answer to the app, and still be at work with it.
    if (!done || signingIn) return
    if (mode === 'signed-in') router.dismissTo('/')
    else if (router.canGoBack()) router.back()
    else router.replace(mode === 'signed-out' ? '/sign-in' : '/')
  }, [done, signingIn, mode, router])

  return (
    <View className="flex-1 items-center justify-center bg-background px-6">
      <Text
        accessibilityLiveRegion="polite"
        className="text-center font-sans text-base text-foreground"
      >
        Signing you in…
      </Text>
    </View>
  )
}
