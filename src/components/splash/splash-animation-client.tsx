'use client'
import * as React from 'react'
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { startBrandHandoff } from '@/lib/ui'
import { IntroSplash } from '@/components/splash/intro-splash'
import { useSplash } from '@/components/splash/splash-provider'
import { clearIntroPending, consumeIntro, isIntroPending } from '@/lib/intro-preference'

/**
 * The intro splash, gated by `@/lib/intro-preference` (#128): it plays on a
 * browser's first app page load, and again only after Settings turns it back
 * on. It mounts in the `(app)` layout, so the public pages and the 404 (which
 * render in the root layout only) never show it (#117).
 *
 * Until the gate decides, it renders an opaque cover that is visible only
 * while the <head> script has marked `<html data-intro="pending">` — so a
 * first load never flashes app content before the splash, and a repeat load
 * never flashes the cover. The server and the first client render agree (the
 * cover in both), so there is no hydration mismatch.
 */
export function SplashAnimationClient(): React.JSX.Element | null {
  const { splashActive, splashSettled, showSplash, endSplash, skipSplash } = useSplash()

  useEffect(() => {
    if (!isIntroPending()) {
      clearIntroPending()
      skipSplash()
      return
    }
    consumeIntro()
    showSplash()
  }, [showSplash, skipSplash])

  // The mark goes only once the splash itself is on screen: dropping it before
  // that commit would hide the cover for a frame and flash the page under it.
  // Gone, it keeps a remount of the app layout in this page load from replaying.
  useEffect(() => {
    if (splashActive) clearIntroPending()
  }, [splashActive])

  if (splashActive) {
    const handleComplete = (): void => {
      void startBrandHandoff(() => {
        flushSync(() => endSplash())
      })
    }
    return <IntroSplash onComplete={handleComplete} />
  }

  if (splashSettled) return null
  return (
    <div data-intro-cover="" aria-hidden="true" className="bg-background fixed inset-0 z-100" />
  )
}
