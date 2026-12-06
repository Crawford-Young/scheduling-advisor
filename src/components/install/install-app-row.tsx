'use client'

import * as React from 'react'
import { useSyncExternalStore } from 'react'
import { Button } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import {
  getInstallMode,
  getServerInstallMode,
  promptInstall,
  subscribeInstallMode,
} from '@/lib/install-prompt'
import { reportError } from '@/lib/report-error'

/**
 * Settings' "Install Cybond" row (cybond-specs#5): the next `Row` of the
 * Integrations list after Google Calendar, not a section of its own. Chromium
 * browsers get an Install button (a 44px target) for their own dialog; iOS,
 * which has no install prompt, gets the Share-sheet steps. Absent when already
 * installed or when the browser offers neither. Read through
 * `useSyncExternalStore`, so the server render and hydration (both hidden)
 * agree.
 */
export function InstallAppRow(): React.JSX.Element | null {
  const mode = useSyncExternalStore(subscribeInstallMode, getInstallMode, getServerInstallMode)
  if (mode === 'hidden') return null

  return (
    <Row
      label="Install Cybond"
      description={
        mode === 'ios'
          ? 'Tap Share, then Add to Home Screen.'
          : 'Open Cybond from your home screen, like any other app.'
      }
      trailing={
        mode === 'prompt' ? (
          <Button
            variant="outline"
            className="h-11"
            onClick={() => promptInstall().catch(reportError)}
          >
            Install
          </Button>
        ) : null
      }
    />
  )
}
