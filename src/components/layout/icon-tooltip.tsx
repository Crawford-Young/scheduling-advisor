'use client'

import * as React from 'react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/lib/ui'

interface IconTooltipProps {
  /** What the control does: the same words as its accessible name. */
  readonly label: string
  /** One icon-only control that takes a ref and spreads its props. */
  readonly children: React.ReactElement
}

/** Shows an icon-only control's name on hover and keyboard focus. */
export function IconTooltip({ label, children }: IconTooltipProps): React.JSX.Element {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
