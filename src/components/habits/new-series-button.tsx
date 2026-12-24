'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button, toast } from '@/lib/ui'
import { NOTICED, noticeOrThrow } from '@/lib/action-error-notice'
import { EventFormDialog, type EventFormValues } from '@/components/forms/event-form-dialog'
import {
  newHabitDefaults,
  toEventCreateInput,
  toSeriesSubmitInput,
} from '@/components/forms/event-form-submit'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import { useBackGuardSweep } from '@/lib/use-back-closes'
import { useReturnFocus } from '@/lib/use-return-focus'
import type { Visibility } from '@/lib/schemas/visibility'

export interface NewSeriesButtonProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.defaultVisibility`) for the Visibility select. */
  readonly defaultVisibility?: Visibility
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for the Shared toggles. */
  readonly shareDetailsByDefault?: boolean
}

/**
 * "New habit" on the Events page: EventFormDialog in create mode, seeded with
 * tracking on and a weekly rule. A repeating submit creates a tracked series (a
 * habit); switching Repeat off creates a one-off event, tracked unless the
 * switch is turned off too (#798).
 */
export function NewSeriesButton({
  use24h,
  defaultVisibility,
  shareDetailsByDefault,
}: NewSeriesButtonProps): React.JSX.Element {
  const router = useRouter()
  // null = closed; a fresh seed per open (conditional mount — no stale draft).
  const [seed, setSeed] = useState<Partial<EventFormValues> | null>(null)
  const [isPending, startTransition] = useTransition()
  const returnFocus = useReturnFocus()
  // Always on the Events page, whose editors mount only as they open.
  useBackGuardSweep()

  function openDialog(): void {
    returnFocus.remember()
    setSeed(newHabitDefaults())
  }

  function handleSubmit(values: EventFormValues): void {
    startTransition(async () => {
      const save = values.recurrence
        ? createSeries(toSeriesSubmitInput(values))
        : createEvent(toEventCreateInput(values))
      const result = await save.catch(noticeOrThrow)
      if (result === NOTICED) return
      if ('error' in result) {
        toast.error('Could not create habit')
        return
      }
      setSeed(null)
      router.refresh()
    })
  }

  return (
    <>
      <Button type="button" onClick={openDialog}>
        <Plus className="mr-1 h-4 w-4" aria-hidden />
        New habit
      </Button>
      {seed !== null && (
        <EventFormDialog
          open
          mode="create"
          onOpenChange={(open) => {
            if (!open) setSeed(null)
          }}
          onCloseAutoFocus={returnFocus.onCloseAutoFocus}
          onSubmit={handleSubmit}
          isPending={isPending}
          use24h={use24h}
          defaultVisibility={defaultVisibility}
          shareDetailsByDefault={shareDetailsByDefault}
          initialValues={seed}
        />
      )}
    </>
  )
}
