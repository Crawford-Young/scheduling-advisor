'use client'
import * as React from 'react'
import { useEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { startBrandHandoff } from '@/lib/ui'
import { IntroSplash } from '@/components/splash/intro-splash'
import { useSplash } from '@/components/splash/splash-provider'
import {
  clearIntroPending,
  consumeIntro,
  isIntroPending,
  restoreIntro,
  subscribeIntroWithdraw,
} from '@/lib/intro-preference'

// On <html> while the handoff runs. With the cover and the splash's own mark,
// globals.css reads it to keep the floating surfaces from painting over them.
const HANDOFF_ATTRIBUTE = 'data-brand-handoff'

/**
 * The intro splash, gated by `@/lib/intro-preference` (#128): it plays on a
 * browser's first app page load, and again only after Settings turns it back
 * on. It mounts in the `(app)` layout, so the public pages and an unmatched
 * URL's 404 (which render in the root layout only) never show it (#117); an
 * app page's notFound() renders inside this layout, and stands it down via
 * `withdrawIntro`.
 *
 * Until the gate decides, it renders an opaque cover that is visible only
 * while the <head> script has marked `<html data-intro="pending">` — so a
 * first load never flashes app content before the splash, and a repeat load
 * never flashes the cover. The server and the first client render agree (the
 * cover in both), so there is no hydration mismatch.
 */
export function SplashAnimationClient(): React.JSX.Element | null {
  const { splashActive, splashSettled, showSplash, endSplash, skipSplash } = useSplash()

  // Listening for a 404 (`withdrawIntro`) only while this load's intro is still
  // undecided or playing: once it has ended, it was seen and stays used up.
  const stopWithdrawListener = useRef<() => void>(() => undefined)
  // What storage held before this load used the intro up. A ref, so StrictMode's
  // dev-only effect replay (which consumes a second time) keeps the first read.
  const priorIntro = useRef<{ readonly value: string | null } | null>(null)

  useEffect(() => {
    if (!isIntroPending()) {
      clearIntroPending()
      skipSplash()
      return
    }
    const stored = consumeIntro()
    const prior = (priorIntro.current ??= { value: stored }).value
    showSplash()
    // Subscribed in the same effect, so a 404 committed with this first render
    // (its effects run after this one) is still heard.
    const stop = subscribeIntroWithdraw(() => {
      stop()
      restoreIntro(prior)
      clearIntroPending()
      endSplash()
    })
    stopWithdrawListener.current = stop
    return stop
  }, [showSplash, skipSplash, endSplash])

  useEffect(() => {
    if (splashSettled) stopWithdrawListener.current()
  }, [splashSettled])

  // The mark goes only once the splash itself is on screen: dropping it before
  // that commit would hide the cover for a frame and flash the page under it.
  // Gone, it keeps a remount of the app layout in this page load from replaying.
  useEffect(() => {
    if (splashActive) clearIntroPending()
  }, [splashActive])

  if (splashActive) {
    const handleComplete = (): void => {
      const root = document.documentElement
      root.setAttribute(HANDOFF_ATTRIBUTE, '')
      void startBrandHandoff(() => {
        flushSync(() => endSplash())
      }).finally(() => root.removeAttribute(HANDOFF_ATTRIBUTE))
    }
    return <IntroSplash onComplete={handleComplete} />
  }

  if (splashSettled) return null
  return (
    <div data-intro-cover="" aria-hidden="true" className="bg-background fixed inset-0 z-100" />
  )
}
