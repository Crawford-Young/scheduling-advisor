'use client'

import * as React from 'react'
import { Button } from '@/lib/ui'
import { useIsClient } from '@/hooks/use-is-client'

interface HeldButtonProps extends React.ComponentProps<typeof Button> {
  /**
   * Also looks unavailable until the page is running, for a press whose loss
   * would read as a fault. It is a real `disabled`, so it is out of the tab
   * order for that moment.
   */
  readonly dimmed?: boolean
}

/**
 * A Button for an action that only scripts can carry out: a press on the
 * server's HTML does nothing, so assistive tech hears it as unavailable until
 * the page is running. `aria-disabled`, not `disabled`: it keeps its place in
 * the tab order and any focus it already has, and it looks the same on every
 * load, unless `dimmed`. A caller's own `disabled` works as on a Button.
 */
export function HeldButton({
  dimmed = false,
  disabled,
  'aria-disabled': ariaDisabled,
  ...props
}: HeldButtonProps): React.JSX.Element {
  const isClient = useIsClient()
  return (
    <Button
      {...props}
      disabled={(dimmed && !isClient) || disabled}
      aria-disabled={isClient ? ariaDisabled : true}
    />
  )
}
