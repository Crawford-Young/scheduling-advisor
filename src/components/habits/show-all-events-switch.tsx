'use client'
import * as React from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { Switch } from '@/lib/ui'
import { showAllEventsHref } from '@/lib/habits-view'

interface ShowAllEventsSwitchProps {
  /** Server state, from `?all=1`. */
  readonly checked: boolean
}

/**
 * The Habits header's one inline switch: off lists habits only, on adds the
 * repeating and one-off events. It replaces the URL inside a transition, so
 * the switch flips at once (optimistic) while the server renders the new list.
 */
export function ShowAllEventsSwitch({ checked }: ShowAllEventsSwitchProps): React.JSX.Element {
  const router = useRouter()
  const pathname = usePathname()
  const id = React.useId()
  const [optimisticChecked, setOptimisticChecked] = React.useOptimistic(checked)

  function handleCheckedChange(next: boolean): void {
    React.startTransition(() => {
      setOptimisticChecked(next)
      router.replace(showAllEventsHref(pathname, next), { scroll: false })
    })
  }

  return (
    // The 20px switch sits inside a 44px-tall label, so the text is part of the target.
    <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      All events
      <Switch id={id} checked={optimisticChecked} onCheckedChange={handleCheckedChange} />
    </label>
  )
}
