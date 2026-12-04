'use client'
import * as React from 'react'
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { BrandSplash, startBrandHandoff } from '@/lib/ui'
import type { SplashQuote } from '@/lib/ui'
import { useSplash } from '@/components/splash/splash-provider'
import { clearIntroPending, consumeIntro, isIntroPending } from '@/lib/intro-preference'

const QUOTES: readonly SplashQuote[] = [
  { text: 'Either you run the day, or the day runs you.', attribution: 'Jim Rohn' },
  {
    text: "You don't rise to the level of your goals. You fall to the level of your systems.",
    attribution: 'James Clear',
  },
  {
    text: "The key is not to prioritize what's on your schedule, but to schedule your priorities.",
    attribution: 'Stephen Covey',
  },
  { text: 'Focus is the art of knowing what to ignore.', attribution: null },
  {
    text: 'Small daily improvements are the key to staggering long-term results.',
    attribution: null,
  },
  {
    text: 'Discipline is choosing between what you want now and what you want most.',
    attribution: 'Abraham Lincoln',
  },
  { text: 'Please actually use the app this time.', attribution: 'Crawford Young, Creator' },
  { text: 'I built this instead of doing my habits.', attribution: 'Crawford Young, Creator' },
  {
    text: 'My therapist said I needed better routines. This seemed easier.',
    attribution: 'Crawford Young, Creator',
  },
  {
    text: "If you're reading this, the app loaded successfully.",
    attribution: 'Crawford Young, Creator',
  },
  {
    text: 'Technically, opening the app counts as a habit.',
    attribution: 'Crawford Young, Creator',
  },
]

const WORDMARK = 'Cybond'
const SPLIT_INDEX = 2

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
  const [quote] = React.useState<SplashQuote>(
    () => QUOTES[Math.floor(Math.random() * QUOTES.length)]!,
  )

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
    return (
      <BrandSplash
        wordmark={WORDMARK}
        splitIndex={SPLIT_INDEX}
        signal="glow"
        quote={quote}
        onComplete={handleComplete}
        handoffName="brand-wordmark"
        exit="external"
      />
    )
  }

  if (splashSettled) return null
  return (
    <div data-intro-cover="" aria-hidden="true" className="bg-background fixed inset-0 z-100" />
  )
}
