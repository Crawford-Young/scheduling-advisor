'use client'
import * as React from 'react'
import { useCallback, useEffect, useRef } from 'react'
import { BRAND_WORDMARK, BrandCrest } from '@/components/layout/brand-mark'

/**
 * How long the intro holds before handing off. The crest draws on over
 * --motion-hero (600 ms) and the wordmark lands by about 550 ms; the handoff
 * morph then takes --motion-slow (400 ms, globals.css), so the whole intro
 * stays within 1.2 s.
 */
export const INTRO_DURATION_MS = 800

interface IntroSplashProps {
  readonly onComplete: () => void
}

/**
 * The intro (#128): the crest draws itself on and the wordmark rises in, on
 * the page's own background (no flash in either theme), then the wordmark
 * morphs into the sidebar `BrandMark` (`handoffName` `brand-wordmark`). A
 * click, tap or any key skips straight to the handoff. Motion lives in
 * globals.css under `prefers-reduced-motion: no-preference`; under reduced
 * motion this never mounts at all (see `isIntroPending`).
 */
export function IntroSplash({ onComplete }: IntroSplashProps): React.JSX.Element {
  const completed = useRef(false)
  const complete = useCallback(() => {
    if (completed.current) return
    completed.current = true
    onComplete()
  }, [onComplete])

  useEffect(() => {
    const timer = window.setTimeout(complete, INTRO_DURATION_MS)
    window.addEventListener('keydown', complete)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', complete)
    }
  }, [complete])

  return (
    <div
      role="status"
      aria-label={`Opening ${BRAND_WORDMARK}`}
      onClick={complete}
      className="bg-background fixed inset-0 z-100 flex cursor-pointer flex-col items-center justify-center gap-5 select-none"
    >
      <BrandCrest className="intro-crest size-24 text-[rgb(var(--accent-text))]" />
      <span
        className="intro-wordmark text-foreground text-4xl font-bold tracking-tight"
        style={{ viewTransitionName: 'brand-wordmark' }}
      >
        {BRAND_WORDMARK}
      </span>
      <span className="sr-only">Press any key or tap to skip.</span>
    </div>
  )
}
