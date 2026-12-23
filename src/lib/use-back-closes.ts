'use client'

import * as React from 'react'
import { openBackLayer, sweepBackGuard } from '@/lib/back-guard'

/**
 * Takes away a guard that a reload left behind. For a page whose panels mount
 * only as they open; `useBackCloses` does it too.
 */
export function useBackGuardSweep(): void {
  React.useEffect(() => sweepBackGuard(), [])
}

/**
 * While `open`, the browser's Back stays on the page and calls `onBack` instead,
 * which closes the panel or keeps it open (to ask first, say). With several
 * open, the one opened last is called.
 */
export function useBackCloses(open: boolean, onBack: () => void): void {
  const latestOnBack = React.useEffectEvent(onBack)
  useBackGuardSweep()
  React.useEffect(() => {
    if (!open) return
    return openBackLayer(() => latestOnBack())
  }, [open])
}
