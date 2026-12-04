'use client'
import * as React from 'react'
import { useSplash } from '@/components/splash/splash-provider'

export const BRAND_WORDMARK = 'Cybond'

/** Sidebar wordmark — morph target for the splash handoff. The
    view-transition-name may exist only once the splash is gone (two mounted
    elements sharing a name make the browser skip the transition). */
export function BrandMark(): React.JSX.Element {
  const { splashActive } = useSplash()
  return (
    <span
      className="text-foreground text-sm font-bold"
      style={splashActive ? undefined : { viewTransitionName: 'brand-wordmark' }}
    >
      {BRAND_WORDMARK}
    </span>
  )
}

interface BrandCrestProps {
  readonly className?: string
}

/**
 * The Cybond crest (shield, two heads, the looped heart) redrawn as strokes
 * from the shipped `public/cybond.png`, so it scales cleanly and takes its
 * colour from `currentColor` (a design token class on the caller). Every
 * stroke has `pathLength="1"`, so a draw-on animation needs no measuring;
 * `data-crest` tells the strokes from the heads.
 */
export function BrandCrest({ className }: BrandCrestProps): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path data-crest="stroke" pathLength={1} d="M5.5 25V8.5L24 4l18.5 4.5V25" />
      <path
        data-crest="stroke"
        pathLength={1}
        d="M24 43C15 37 5.5 31 5.5 26c0-4 3.5-6.5 7.5-6.5 4 0 7 2.5 11 7.5 4-5 7-7.5 11-7.5 4 0 7.5 2.5 7.5 6.5 0 5-9.5 11-18.5 17z"
      />
      <path data-crest="stroke" pathLength={1} d="M24 28a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5" />
      <circle data-crest="head" cx="13" cy="14.5" r="2.6" fill="currentColor" stroke="none" />
      <circle data-crest="head" cx="35" cy="14.5" r="2.6" fill="currentColor" stroke="none" />
    </svg>
  )
}
