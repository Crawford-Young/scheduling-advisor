'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button } from '@/lib/ui'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { isAlreadySaved } from '@/lib/already-saved'
import { EventFormDialog, type EventFormValues } from '@/components/forms/event-form-dialog'
import {
  createEventOnce,
  noticeNotCreated,
  openCreateForm,
  sendTry,
} from '@/components/forms/create-once'
import {
  newHabitDefaults,
  toEventCreateInput,
  toSeriesSubmitInput,
} from '@/components/forms/event-form-submit'
import { createSeries } from '@/server/actions/series'
import { useBackGuardSweep } from '@/lib/use-back-closes'
import { useReturnFocus } from '@/lib/use-return-focus'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DayWindow } from '@/lib/calendar-windows'

export interface NewSeriesButtonProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.defaultVisibility`) for the Visibility select. */
  readonly defaultVisibility?: Visibility
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for the Shared toggles. */
  readonly shareDetailsByDefault?: boolean
  /** Wake and sleep hours, Sunday first: a new habit is offered inside them. */
  readonly dayWindows?: readonly DayWindow[]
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
  dayWindows,
}: NewSeriesButtonProps): React.JSX.Element {
  const router = useRouter()
  // null = closed; a fresh seed per open (conditional mount — no stale draft).
  const [seed, setSeed] = useState<Partial<EventFormValues> | null>(null)
  const [isPending, startTransition] = useTransition()
  const returnFocus = useReturnFocus()
  const formRef = React.useRef(openCreateForm(undefined, shareDetailsByDefault))
  const catchUp = useRefreshWhenReachable(() => startTransition(() => router.refresh()))
  // Always on the Events page, whose editors mount only as they open.
  useBackGuardSweep()

  function openDialog(): void {
    returnFocus.remember()
    formRef.current = openCreateForm(undefined, shareDetailsByDefault)
    setSeed(newHabitDefaults(dayWindows))
  }

  function handleSubmit(values: EventFormValues): void {
    const form = formRef.current
    const kind = values.recurrence ? 'series' : 'event'
    startTransition(async () => {
      const save = (): Promise<object> =>
        values.recurrence
          ? createSeries(toSeriesSubmitInput({ ...values, seriesId: form.seriesId }))
          : createEventOnce(form, toEventCreateInput(values))
      const result = await sendTry(form, kind, save).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        catchUp()
        return
      }
      if ('error' in result) {
        noticeNotCreated(result, form, 'Could not create habit', use24h ?? false)
        // The page then shows the event as it is stored, behind the form.
        if (isAlreadySaved(result)) router.refresh()
        return
      }
      setSeed(null)
      router.refresh()
    })
  }

  return (
    <>
      <Button type="button" className="min-h-11" onClick={openDialog}>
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
