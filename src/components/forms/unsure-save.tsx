'use client'

import { Button } from '@crawfordyoung/ui'
import * as React from 'react'
import { RELOAD_LABEL } from '@/lib/action-error-notice'

export const UNSURE_SAVE =
  "We couldn't tell if this saved. Reload to see what's stored, then change it again."

/** Says that nobody can tell what is stored, with a Reload to find out. */
export function UnsureNotice({ text }: { readonly text: string }): React.JSX.Element {
  return (
    <div role="alert" className="flex w-full flex-col items-start gap-2 text-sm">
      <p className="text-destructive-text">{text}</p>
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

/**
 * What an edit form shows after a save that may or may not be stored. Its Save
 * sends nothing more until the page is reloaded: a second try would be worked out
 * from a copy nobody can vouch for. What was typed stays, to be read and copied.
 */
export function UnsureSave(): React.JSX.Element {
  return <UnsureNotice text={UNSURE_SAVE} />
}
