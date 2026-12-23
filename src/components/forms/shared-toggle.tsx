'use client'

import * as React from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Button } from '@/lib/ui'
import { IconTooltip } from '@/components/layout/icon-tooltip'

/** Shown once, under the Visibility select, while sharing cannot apply. */
export const SHARING_DISABLED_HINT = 'Details are only shared on Public or Friends events'

export interface SharedToggleProps {
  /** What it shares, as named in "Share <subject>" (e.g. "location", "Note 1"). */
  readonly subject: string
  readonly shared: boolean
  readonly onSharedChange: (shared: boolean) => void
  /**
   * The id of the one hint explaining why sharing is off, or null when sharing
   * applies. While set the toggle is aria-disabled (never natively disabled,
   * which drops focus) and a click changes nothing, so the value is kept.
   */
  readonly disabledHintId: string | null
}

/**
 * The "Shared" eye toggle beside an event detail (cybond-specs#8): pressed
 * means people who can see the event in full also see this detail.
 */
export function SharedToggle({
  subject,
  shared,
  onSharedChange,
  disabledHintId,
}: SharedToggleProps): React.JSX.Element {
  const disabled = disabledHintId !== null
  const Icon = shared ? Eye : EyeOff
  const label = `Share ${subject}`
  return (
    <IconTooltip label={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        aria-pressed={shared}
        aria-disabled={disabled}
        aria-describedby={disabledHintId ?? undefined}
        // Disabled reads as a muted icon in a dashed outline rather than a fade:
        // an opacity fade was hard to see in the light theme and drags the icon
        // under 3:1, while muted-foreground keeps it legible in both themes.
        className="aria-disabled:text-muted-foreground aria-disabled:border-border aria-disabled:hover:text-muted-foreground aria-disabled:cursor-not-allowed aria-disabled:border aria-disabled:border-dashed aria-disabled:hover:bg-transparent"
        onClick={() => !disabled && onSharedChange(!shared)}
      >
        <Icon aria-hidden="true" className="size-4" />
      </Button>
    </IconTooltip>
  )
}
