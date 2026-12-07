'use client'

import * as React from 'react'
import { useEffect, useState } from 'react'
import { QUOTES, quoteLabel } from '@/lib/quotes'
import {
  newSeed,
  nextRotation,
  parseRotation,
  rotationIndex,
  startRotation,
  type QuoteRotation,
} from '@/lib/quote-rotation'

/** How long one quote stays up before the next (cybond-specs#35: about 20 s). */
export const QUOTE_INTERVAL_MS = 20_000
/** The fade out before a swap; the fade back in runs on the same CSS duration (--motion-base). */
export const QUOTE_FADE_MS = 250
/** The session's rotation, so a reload resumes it and a new session starts elsewhere. */
export const QUOTE_ROTATION_STORAGE_KEY = 'cybond-quote-rotation'
/** The fixed seed the server renders with, so server and client markup match. */
export const SSR_QUOTE_SEED = 0

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function readStoredRotation(): QuoteRotation | null {
  try {
    return parseRotation(sessionStorage.getItem(QUOTE_ROTATION_STORAGE_KEY), QUOTES.length)
  } catch {
    return null
  }
}

function storeRotation(rotation: QuoteRotation): void {
  try {
    sessionStorage.setItem(QUOTE_ROTATION_STORAGE_KEY, JSON.stringify(rotation))
  } catch {
    // Blocked storage: the rotation still runs, it just restarts on a reload.
  }
}

/**
 * The top bar's quote (cybond-specs#35): one whole line at a time, swapped every
 * QUOTE_INTERVAL_MS with a fade (a plain swap under reduced motion); a tap shows
 * the next. A button, not a live region, so a screen reader is never interrupted.
 * The timer stops while the tab is hidden. Below sm, and wherever its slot is
 * too narrow to read, it does not show.
 */
export function TopbarQuote(): React.JSX.Element {
  const [rotation, setRotation] = useState<QuoteRotation>(() => startRotation(SSR_QUOTE_SEED))
  // False until the session's rotation is in, so the server's quote never flashes.
  const [ready, setReady] = useState(false)
  const [fading, setFading] = useState(false)
  // Bumped on a tap, which restarts the timer so the new quote gets a full interval.
  const [restartKey, setRestartKey] = useState(0)

  useEffect(() => {
    const rotation = readStoredRotation() ?? startRotation(newSeed(Math.random))
    // eslint-disable-next-line react-hooks/set-state-in-effect -- session storage is client-only; reading it during render would mismatch hydration
    setRotation(rotation)
    setReady(true)
  }, [])

  useEffect(() => {
    if (ready) storeRotation(rotation)
  }, [ready, rotation])

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined
    let fade: ReturnType<typeof setTimeout> | undefined

    function showNext(): void {
      setRotation((current) => nextRotation(current, QUOTES.length))
    }
    function tick(): void {
      if (window.matchMedia(REDUCED_MOTION_QUERY).matches) {
        showNext()
        return
      }
      setFading(true)
      fade = setTimeout(() => {
        fade = undefined
        showNext()
        setFading(false)
      }, QUOTE_FADE_MS)
    }
    function clearTimers(): void {
      clearInterval(interval)
      clearTimeout(fade)
      interval = undefined
      fade = undefined
    }
    function start(): void {
      interval = setInterval(tick, QUOTE_INTERVAL_MS)
    }
    function handleVisibility(): void {
      clearTimers()
      setFading(false)
      if (document.visibilityState === 'visible') start()
    }

    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      clearTimers()
    }
  }, [restartKey])

  function handleClick(): void {
    setRotation((current) => nextRotation(current, QUOTES.length))
    setFading(false)
    setRestartKey((key) => key + 1)
  }

  const label = quoteLabel(QUOTES[rotationIndex(rotation, QUOTES.length)]!)
  const hidden = !ready || fading

  return (
    <div className="@container hidden min-w-0 sm:block">
      <button
        type="button"
        onClick={handleClick}
        aria-label={`${label} (Next quote)`}
        title={label}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring hidden min-h-10 w-full min-w-0 items-center rounded-md text-left text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none @min-[10rem]:flex"
      >
        <span
          className={`${hidden ? 'opacity-0' : 'opacity-100'} block min-w-0 truncate transition-opacity duration-(--motion-base) motion-reduce:transition-none`}
        >
          {label}
        </span>
      </button>
    </div>
  )
}
