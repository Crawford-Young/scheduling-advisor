'use client'

import * as React from 'react'
import { Button } from '@/lib/ui'
import { useIsClient } from '@/hooks/use-is-client'

/**
 * A Button for an action that only scripts can carry out: a press on the
 * server's HTML does nothing, so it reads as unavailable until the page is
 * running. `aria-disabled`, not `disabled`: it keeps its place in the tab order
 * and any focus it already has, and it looks the same on every load. A
 * caller's own `disabled` works as on a Button.
 */
export function HeldButton({
  'aria-disabled': ariaDisabled,
  ...props
}: React.ComponentProps<typeof Button>): React.JSX.Element {
  const isClient = useIsClient()
  return <Button {...props} aria-disabled={isClient ? ariaDisabled : true} />
}
