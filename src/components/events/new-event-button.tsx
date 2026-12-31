'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button, toast } from '@/lib/ui'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { isAlreadySaved } from '@/lib/already-saved'
import { EventFormDialog, type EventFormValues } from '@/components/forms/event-form-dialog'
import { noticeNotCreated, openCreateForm, sendTry } from '@/components/forms/create-once'
import { newEventSeed } from '@/components/forms/event-form-submit'
import { prepareCreate } from '@/components/forms/create-from-form'
import { latestView, replaceView } from '@/components/events/sent-view'
import { DEFAULT_EVENTS_VIEW, viewHides, type EventsView } from '@/lib/events-view'
import { useBackGuardSweep } from '@/lib/use-back-closes'
import { useReturnFocus } from '@/lib/use-return-focus'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DayWindow } from '@/lib/calendar-windows'
import type { MenuTemplate } from '@/lib/event-templates'

const HIDDEN_NOTICE = 'Added, but not shown in this view.'

export interface NewEventButtonProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.defaultVisibility`) for the Visibility select. */
  readonly defaultVisibility?: Visibility
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for the Shared toggles. */
  readonly shareDetailsByDefault?: boolean
  /** Wake and sleep hours, Sunday first: a new event is offered inside them. */
  readonly dayWindows?: readonly DayWindow[]
  /** The person's own templates, for "Add from template". */
  readonly myTemplates?: readonly MenuTemplate[]
  /** What the list shows, to say when a new event is not in it. */
  readonly view?: EventsView
}

/**
 * "New event" on the Events page: the form the calendar's Add opens, with the
 * same seed and the same create calls (cybond-specs#87). A repeating submit
 * makes a series; tracking it is a choice in the form.
 */
export function NewEventButton({
  use24h,
  defaultVisibility,
  shareDetailsByDefault,
  dayWindows,
  myTemplates,
  view = DEFAULT_EVENTS_VIEW,
}: NewEventButtonProps): React.JSX.Element {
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
    setSeed(newEventSeed(dayWindows))
  }

  // The list may be narrowed past what was just made: say so, and offer it.
  function noticeIfHidden(values: EventFormValues): void {
    const { title, recurrence, tracked, endAt, repeatOn } = values
    const repeats = Boolean(recurrence)
    const over = !repeats && !repeatOn && endAt != null && Date.parse(endAt) <= Date.now()
    const shown = latestView(view)
    if (!viewHides(shown, { title, repeats, tracked: tracked ?? repeats, over })) return
    toast.success(HIDDEN_NOTICE, {
      action: {
        label: 'Show it',
        onClick: () =>
          replaceView(router, {
            ...DEFAULT_EVENTS_VIEW,
            sort: latestView(view).sort,
            past: over,
          }),
      },
    })
  }

  function handleSubmit(values: EventFormValues): void {
    const form = formRef.current
    const { kind, save } = prepareCreate(form, values)
    startTransition(async () => {
      const result = await sendTry(form, kind, save).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        catchUp()
        return
      }
      if ('error' in result) {
        noticeNotCreated(result, form, 'Could not create event', use24h ?? false)
        // The page then shows the event as it is stored, behind the form.
        if (isAlreadySaved(result)) router.refresh()
        return
      }
      setSeed(null)
      noticeIfHidden(values)
      router.refresh()
    })
  }

  return (
    <>
      <Button type="button" className="min-h-11" onClick={openDialog}>
        <Plus className="mr-1 h-4 w-4" aria-hidden />
        New event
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
          showRepeatOn
          myTemplates={myTemplates}
        />
      )}
    </>
  )
}
