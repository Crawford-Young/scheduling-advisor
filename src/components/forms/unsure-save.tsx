'use client'

import { Button } from '@crawfordyoung/ui'
import * as React from 'react'
import { RELOAD_LABEL } from '@/lib/action-error-notice'

export const UNSURE_SAVE =
  "We couldn't tell if this saved. Reload to see what's stored, then change it again."

/**
 * What an edit form shows after a save that may or may not be stored. Its Save
 * sends nothing more until the page is reloaded: a second try would be worked out
 * from a copy nobody can vouch for. What was typed stays, to be read and copied.
 */
export function UnsureSave(): React.JSX.Element {
  return (
    <div role="alert" className="flex w-full flex-col items-start gap-2 text-sm">
      <p className="text-destructive-text">{UNSURE_SAVE}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        onClick={() => window.location.reload()}
      >
        {RELOAD_LABEL}
      </Button>
    </div>
  )
}
