'use client'

import * as React from 'react'
import { useSyncExternalStore } from 'react'
import { Button } from '@/lib/ui'
import {
  getInstallMode,
  getServerInstallMode,
  promptInstall,
  subscribeInstallMode,
} from '@/lib/install-prompt'
import { reportError } from '@/lib/report-error'

/**
 * Settings' "Install Cybond" row (cybond-specs#5), a plain row in the
 * Integrations card with the same shape as Google Calendar's, not a card of
 * its own. Chromium browsers get an Install button for their own dialog; iOS,
 * which has no install prompt, gets the Share-sheet steps. Absent when already
 * installed or when the browser offers neither. Read through
 * `useSyncExternalStore`, so the server render and hydration (both hidden)
 * agree.
 */
export function InstallAppRow(): React.JSX.Element | null {
  const mode = useSyncExternalStore(subscribeInstallMode, getInstallMode, getServerInstallMode)
  if (mode === 'hidden') return null

  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="space-y-1">
        <p className="font-medium">Install Cybond</p>
        <p className="text-muted-foreground text-sm">
          {mode === 'ios'
            ? 'Tap Share, then Add to Home Screen.'
            : 'Open Cybond from your home screen, like any other app.'}
        </p>
      </div>
      {mode === 'prompt' && (
        <Button variant="outline" onClick={() => promptInstall().catch(reportError)}>
          Install
        </Button>
      )}
    </div>
  )
}
