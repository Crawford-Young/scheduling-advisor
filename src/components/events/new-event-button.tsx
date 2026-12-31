'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button, toast } from '@/lib/ui'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { isAlreadySaved } from '@/lib/already-saved'
import {
  EventFormDialog,
  type EventFormDialogProps,
  type EventFormValues,
} from '@/components/forms/event-form-dialog'
import {
  noticeNotCreated,
  openCreateForm,
  sendTry,
  type CreateKind,
} from '@/components/forms/create-once'
import { newEventSeed } from '@/components/forms/event-form-submit'
import { prepareCreate } from '@/components/forms/create-from-form'
import { latestView, replaceView } from '@/components/events/sent-view'
import { showRow } from '@/components/events/show-row'
import { DEFAULT_EVENTS_VIEW, searchFor, type EventsView } from '@/lib/events-view'
import { useBackGuardSweep } from '@/lib/use-back-closes'
import { useReturnFocus } from '@/lib/use-return-focus'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DayWindow } from '@/lib/calendar-windows'

const ADDED_NOTICE = 'Event added'

interface SavedRow {
  readonly id: string
}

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
  readonly myTemplates?: EventFormDialogProps['myTemplates']
  /** What the list shows: "Show it" keeps its sort. */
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

  // Wherever the new row ended up, "Show it" searches for it, with Past open for
  // one that has ended, and the list brings the row on screen.
  function noticeAdded(title: string, saved: object, kind: CreateKind): void {
    const { data } = saved as { readonly data?: SavedRow | readonly SavedRow[] }
    // Several copies: the first is enough.
    const row = [data].flat()[0]
    const q = searchFor(title)
    toast.success(ADDED_NOTICE, {
      action: {
        label: 'Show it',
        onClick: () => {
          if (row) showRow({ key: `${kind === 'series' ? 'series' : 'event'}-${row.id}`, q })
          const { sort } = latestView(view)
          replaceView(router, { ...DEFAULT_EVENTS_VIEW, q, sort, past: true })
        },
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
      noticeAdded(values.title, result, kind)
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
