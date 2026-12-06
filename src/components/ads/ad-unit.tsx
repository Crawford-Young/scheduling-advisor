'use client'

import * as React from 'react'
import Script from 'next/script'
import { ADSENSE_CLIENT, ADSENSE_SCRIPT_SRC } from '@/lib/adsense'

declare global {
  interface Window {
    /** AdSense's command queue; the loader drains it once it runs. */
    adsbygoogle?: unknown[]
  }
}

// Slots already handed to AdSense. StrictMode replays the mount effect on the
// same <ins>, and a second push for a filled slot throws "already have ads".
const requestedSlots = new WeakSet<HTMLModElement>()

interface AdUnitProps {
  readonly slot: string
}

/**
 * One responsive AdSense unit with no chrome of its own (#129). `MemberAd`
 * decides on the server who gets it, so the loader only ever reaches a free
 * member's page. It takes no space until AdSense marks it filled: no reserved
 * height (it is the last thing in the column, so filling it shifts nothing,
 * and a reserve would stay behind as dead space whenever the loader is
 * blocked), and the 40 px section gap above it arrives with the ad. So does
 * 80 px of bottom PADDING on a plain wrapper, turned on only while it holds a
 * filled slot, which keeps the floating Cy button (56 px plus its 24 px inset)
 * off the ad at the end of the scroll. Padding, not a margin on the slot: the
 * page column is a fixed-height box whose content overflows into the scroller,
 * and only what lies inside a box's border edge extends that scrollable
 * overflow, so a bottom margin (and the column's own padding) is cut off. An
 * unfilled slot is hidden outright, leaving the wrapper with no height. Until
 * AdSense reports a verdict the slot is invisible but keeps its box: AdSense
 * sizes it (and drops in a blank iframe) about two seconds before it says
 * filled or unfilled, and it still needs the slot's width to size the unit
 * (#152).
 */
export function AdUnit({ slot }: AdUnitProps): React.JSX.Element {
  const insRef = React.useRef<HTMLModElement>(null)

  React.useEffect(() => {
    const ins = insRef.current
    if (!ins || requestedSlots.has(ins)) return
    requestedSlots.add(ins)
    try {
      ;(window.adsbygoogle = window.adsbygoogle || []).push({})
    } catch {
      // An ad that cannot be served must never take the page down with it.
    }
  }, [])

  return (
    <>
      <Script
        id="adsbygoogle-loader"
        src={ADSENSE_SCRIPT_SRC}
        strategy="afterInteractive"
        crossOrigin="anonymous"
      />
      <div className="md:has-[ins[data-ad-status=filled]]:pb-20">
        <ins
          ref={insRef}
          className="adsbygoogle mx-auto block max-w-5xl not-data-[ad-status=filled]:invisible data-[ad-status=filled]:mt-10 data-[ad-status=unfilled]:hidden!"
          data-ad-client={ADSENSE_CLIENT}
          data-ad-slot={slot}
          data-ad-format="auto"
          data-full-width-responsive="true"
        />
      </div>
    </>
  )
}
