'use client'
import { useCallback, useEffect, useState } from 'react'

export interface Leaving {
  /** From the press until the next page is on screen: nothing should be pressed twice. */
  readonly leaving: boolean
  readonly leaveFor: (address: string) => void
}

/**
 * A full page load to another address. The browser may keep this page and show
 * it again as it was on Back, so coming back turns `leaving` off.
 */
export function useLeaving(): Leaving {
  const [leaving, setLeaving] = useState(false)

  useEffect(() => {
    const back = (): void => setLeaving(false)
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [])

  const leaveFor = useCallback((address: string): void => {
    setLeaving(true)
    window.location.assign(address)
  }, [])

  return { leaving, leaveFor }
}
