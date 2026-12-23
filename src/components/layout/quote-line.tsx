'use client'

import * as React from 'react'
import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { QUOTES, quoteLabel } from '@/lib/quotes'
import {
  newSeed,
  nextRotation,
  parseRotation,
  rotationIndex,
  startRotation,
  type QuoteRotation,
} from '@/lib/quote-rotation'
import { PHONE_QUERY } from '@/lib/phone-width'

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

/** Focused flows the quote line stays out of: the chat page and a session. */
const FOCUSED_ROUTE_PATTERN = /^\/(?:chat(?:\/|$)|sessions\/)/

/**
 * The quote line under the top bar (cybond-specs#35), on every main screen
 * from md up but never in a focused flow; CSS hides it on a phone, so nothing
 * shifts at hydration. It shows one whole line at a time, wrapped rather than
 * cut off, swapped every QUOTE_INTERVAL_MS with a fade (a plain swap under
 * reduced motion); a tap shows the next. A button, not a live region, so a
 * screen reader is never interrupted. The timer stops while the tab or the
 * line is hidden.
 */
export function QuoteLine(): React.JSX.Element | null {
  return FOCUSED_ROUTE_PATTERN.test(usePathname()) ? null : <RotatingQuote />
}

/** Every line, stacked invisibly in the shown line's grid cell to hold its tallest height. */
const QUOTE_SIZER = (
  <span aria-hidden="true" className="invisible grid [grid-area:1/1]">
    {QUOTES.map((quote) => {
      const label = quoteLabel(quote)
      return (
        <span key={label} className="self-start [grid-area:1/1]">
          {label}
        </span>
      )
    })}
  </span>
)

function RotatingQuote(): React.JSX.Element {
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
    const phone = window.matchMedia(PHONE_QUERY)
    function startIfShown(): void {
      if (document.visibilityState !== 'visible' || phone.matches) return
      interval = setInterval(tick, QUOTE_INTERVAL_MS)
    }
    function handleShownChange(): void {
      clearTimers()
      setFading(false)
      startIfShown()
    }

    startIfShown()
    document.addEventListener('visibilitychange', handleShownChange)
    phone.addEventListener('change', handleShownChange)
    return () => {
      document.removeEventListener('visibilitychange', handleShownChange)
      phone.removeEventListener('change', handleShownChange)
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
    <div data-quote-line className="border-border shrink-0 border-b px-4 py-0.5 max-md:hidden">
      <button
        type="button"
        onClick={handleClick}
        aria-label={`${label} (Next quote)`}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring grid w-full rounded-sm py-1 text-center text-xs leading-4 transition-colors focus-visible:ring-2 focus-visible:outline-none"
      >
        {QUOTE_SIZER}
        <span
          className={`${hidden ? 'opacity-0' : 'opacity-100'} self-start transition-opacity duration-(--motion-base) [grid-area:1/1] motion-reduce:transition-none`}
        >
          {label}
        </span>
      </button>
    </div>
  )
}
