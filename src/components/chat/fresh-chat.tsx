'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'

const LOADING_NOTE = 'Loading the newest messages…'

// The page payloads this tab has drawn. In memory, like the router cache they
// come from: a full page load empties both. Only effects add to it, so it stays
// empty on the server, and the first client render matches the server's HTML.
const shownPayloads = new Set<string>()

/**
 * A payload drawn before may miss messages sent since. Offline it is still the
 * best there is: a refresh that cannot reach the server makes Next load the
 * whole page, which is then the browser's error page.
 */
function needsNewer(payloadId: string): boolean {
  return shownPayloads.has(payloadId) && window.navigator.onLine
}

export interface FreshChatProps {
  /** New for every server render of the page. */
  readonly payloadId: string
  /** Shown while a newer payload is on its way. */
  readonly skeleton: React.ReactNode
  /** The chat, which reads its stored messages once, at mount. */
  readonly children: React.ReactNode
}

/**
 * Keeps an old view of the conversation off the screen. On Back or Forward Next
 * draws the payload it kept, whatever its age, without the messages exchanged
 * after it was made. Such a payload is not drawn: the page is read again, and
 * the chat mounts with the answer. A chat that is open stays mounted, whatever
 * payload arrives. There is no time limit on the wait: a refresh cannot be
 * cancelled, and one that fails reloads the page, which would take a draft typed
 * into an old view with it.
 */
export function FreshChat({ payloadId, skeleton, children }: FreshChatProps): React.JSX.Element {
  const router = useRouter()
  // The old payload to be replaced; null once the chat is open, for good.
  const [stalePayload, setStalePayload] = React.useState(() =>
    needsNewer(payloadId) ? payloadId : null,
  )
  if (stalePayload !== null && stalePayload !== payloadId) {
    setStalePayload(needsNewer(payloadId) ? payloadId : null)
  }

  // The ref keeps StrictMode's second effect run in dev from asking twice.
  const askedForRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (stalePayload === null) {
      shownPayloads.add(payloadId)
      return
    }
    if (askedForRef.current === stalePayload) return
    askedForRef.current = stalePayload
    router.refresh()
  }, [stalePayload, payloadId, router])

  if (stalePayload === null) return <>{children}</>
  return (
    <>
      {/* Beside the skeleton, whose aria-busy would hold the message back. */}
      <p role="status" className="sr-only">
        {LOADING_NOTE}
      </p>
      {skeleton}
    </>
  )
}
