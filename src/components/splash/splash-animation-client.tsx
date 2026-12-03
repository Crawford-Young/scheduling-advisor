'use client'
import * as React from 'react'
import { startTransition, useEffect } from 'react'
import { flushSync } from 'react-dom'
import { usePathname } from 'next/navigation'
import { BrandSplash, startBrandHandoff } from '@/lib/ui'
import type { SplashQuote } from '@/lib/ui'
import { useSplash } from '@/components/splash/splash-provider'
import { STATIC_ROUTES } from '@/lib/site-routes'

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

const SPLASH_KEY = 'cybond-splash-v1'
const WORDMARK = 'Cybond'
const SPLIT_INDEX = 2

/**
 * The splash is a full-screen opaque overlay, so it plays on the app's own
 * routes only. On the public pages (`STATIC_ROUTES`) it would hide the page's
 * content for its first seconds from every cold visitor, and from any crawler
 * or review tool that renders the page and reads what is visible at load. The
 * session key stays unset there, so the splash still plays once, on the first
 * app route the visitor reaches.
 */
export function SplashAnimationClient(): React.JSX.Element | null {
  const pathname = usePathname()
  const isPublicPage = STATIC_ROUTES.includes(pathname)
  const { splashActive, showSplash, endSplash, skipSplash } = useSplash()
  const [quote] = React.useState<SplashQuote>(
    () => QUOTES[Math.floor(Math.random() * QUOTES.length)]!,
  )

  useEffect(() => {
    if (isPublicPage) return
    if (sessionStorage.getItem(SPLASH_KEY)) {
      // Already played this session: nothing will cover the page.
      skipSplash()
      return
    }
    sessionStorage.setItem(SPLASH_KEY, '1')
    startTransition(() => showSplash())
  }, [isPublicPage, showSplash, skipSplash])

  if (!splashActive) return null

  function handleComplete(): void {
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
