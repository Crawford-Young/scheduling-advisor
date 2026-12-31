'use client'
// "Add to series" on the Events page (cybond-specs#46): one-off events listed
// under a series the person already has. The header's button picks events, then
// the series; a row's button starts at the series. Undo is in the toast. Focus
// goes back to the button that opened the dialog, and once the list refreshes
// without that row, to the header's button, a group or the page's heading.
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { ListPlus } from 'lucide-react'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  toast,
} from '@/lib/ui'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { actionErrorText } from '@/lib/goals/builder'
import { useReturnFocus } from '@/lib/use-return-focus'
import { addToSeries, undoAddToSeries } from '@/server/actions/series-added'
import type { AddChoices, AddableEvent, AddTarget } from '@/server/queries/series-added'
import { AddToSeriesContext, useAddToSeries, type AddToSeriesValue } from './add-to-series-context'
import { formatEventStart } from './event-row-parts'
import { sectionId } from './events-list'
import { focusFell, focusOrHeading } from './focus-fell'

const ADD_FAILED = 'Could not add to this series.'
const UNDO_FAILED = 'Could not undo this.'
const TARGET_CLASS = 'min-h-11'
const DIALOG_CLASS = `${DIALOG_GUTTER_CLASS} max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md`
// Long lists scroll on their own, so the dialog's buttons stay in reach. The
// padding keeps the focus rings inside the scrolled box.
const LIST_CLASS = 'max-h-[50dvh] overflow-y-auto px-1'
/** Marks the header's button, for focus to go to once a row's is gone. */
const HEADER_BUTTON_ATTRIBUTE = 'data-add-to-series'

interface EventStepProps {
  readonly events: readonly AddableEvent[]
  readonly picked: ReadonlySet<string>
  readonly onPick: (id: string, checked: boolean) => void
  readonly use24h: boolean
  readonly timeZone: string
}

function EventStep({
  events,
  picked,
  onPick,
  use24h,
  timeZone,
}: EventStepProps): React.JSX.Element {
  const id = React.useId()
  return (
    <fieldset>
      <legend className="mb-1 text-sm font-medium">Events to add</legend>
      <div className={LIST_CLASS}>
        {events.map((event) => (
          <div key={event.id} className="flex items-center gap-3">
            <Checkbox
              id={`${id}-${event.id}`}
              checked={picked.has(event.id)}
              onCheckedChange={(next) => onPick(event.id, next === true)}
            />
            <Label
              htmlFor={`${id}-${event.id}`}
              className={`${TARGET_CLASS} flex flex-1 flex-col items-start justify-center gap-0.5 py-1 wrap-anywhere`}
            >
              {event.title}{' '}
              <span className="text-muted-foreground text-xs font-normal">
                {formatEventStart(
                  {
                    startAt: event.startAt.toISOString(),
                    endAt: event.endAt?.toISOString() ?? null,
                    allDay: event.allDay,
                  },
                  use24h,
                  timeZone,
                )}
              </span>
            </Label>
          </div>
        ))}
      </div>
    </fieldset>
  )
}

interface SeriesStepProps {
  readonly series: readonly AddTarget[]
  readonly chosen: AddTarget | undefined
  readonly onChoose: (id: string) => void
  /** How many events are being added. */
  readonly count: number
}

function SeriesStep({ series, chosen, onChoose, count }: SeriesStepProps): React.JSX.Element {
  const id = React.useId()
  const subject = count === 1 ? 'It' : 'They'
  return (
    <div className="space-y-3 text-sm">
      <div>
        <p id={`${id}-label`} className="mb-1 font-medium">
          Series
        </p>
        <RadioGroup
          aria-labelledby={`${id}-label`}
          className={`gap-0 ${LIST_CLASS}`}
          value={chosen?.id ?? ''}
          onValueChange={onChoose}
        >
          {series.map((row) => (
            <div key={row.id} className="flex items-center gap-3">
              <RadioGroupItem id={`${id}-${row.id}`} value={row.id} />
              <Label
                htmlFor={`${id}-${row.id}`}
                className={`${TARGET_CLASS} flex flex-1 items-center wrap-anywhere`}
              >
                {row.title}
              </Label>
            </div>
          ))}
        </RadioGroup>
      </div>
      {/* Always mounted, so the line is announced as a series is chosen. */}
      <p role="status" className="empty:hidden">
        {chosen?.hasTarget ? `${subject} won’t count toward the series’ weekly target.` : null}
      </p>
    </div>
  )
}

interface AddFlowProps extends AddToSeriesChoices {
  /** The one event being added; null to pick them first. */
  readonly eventId: string | null
  readonly onDone: () => void
  readonly onAdded: (seriesTitle: string, mergeId: string) => void
}

/** The dialog's one or two steps; mounted per opening, so each opening starts fresh. */
function AddFlow({
  choices,
  use24h,
  timeZone,
  eventId,
  onDone,
  onAdded,
}: AddFlowProps): React.JSX.Element {
  const [step, setStep] = React.useState<'events' | 'series'>(
    eventId === null ? 'events' : 'series',
  )
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(
    new Set(eventId === null ? [] : [eventId]),
  )
  const [seriesId, setSeriesId] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [pending, startTransition] = React.useTransition()
  const adding = choices.events.filter((event) => picked.has(event.id))
  const chosen = choices.series.find((series) => series.id === seriesId)
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  const shownStep = React.useRef(step)

  // Each step opens at the dialog's top, with focus on the dialog.
  React.useLayoutEffect(() => {
    if (shownStep.current === step) return
    shownStep.current = step
    const dialog = headingRef.current!.closest<HTMLElement>('[role="dialog"]')!
    dialog.scrollTop = 0
    dialog.focus({ preventScroll: true })
  }, [step])

  const onPick = (id: string, checked: boolean): void => {
    setPicked((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const runAdd = (target: AddTarget): void => {
    setError(null)
    startTransition(async () => {
      const result = await addToSeries({
        seriesId: target.id,
        eventIds: adding.map((event) => event.id),
      }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        setError(actionErrorText(result?.error, ADD_FAILED))
        return
      }
      onAdded(target.title, result.data.mergeId)
    })
  }

  const back = (): void => {
    setError(null)
    setStep('events')
  }

  const one = adding.length === 1
  const what = one ? `“${adding[0]!.title}”` : `${adding.length} events`

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={headingRef}>Add to series</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {step === 'events'
            ? 'Pick one-off events to list under a series.'
            : `Choose a series for ${what}. ${one ? 'It keeps its date' : 'They keep their dates'} and details. Sharing becomes the stricter of the event’s and the series’.`}
        </DialogDescription>
      </DialogHeader>
      {step === 'events' ? (
        <EventStep
          events={choices.events}
          picked={picked}
          onPick={onPick}
          use24h={use24h}
          timeZone={timeZone}
        />
      ) : (
        <SeriesStep
          series={choices.series}
          chosen={chosen}
          onChoose={setSeriesId}
          count={adding.length}
        />
      )}
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <DialogFooter className="max-sm:gap-2">
        <Button
          variant="outline"
          className={TARGET_CLASS}
          onClick={step === 'series' && eventId === null ? back : onDone}
        >
          {step === 'series' && eventId === null ? 'Back' : 'Cancel'}
        </Button>
        {step === 'events' ? (
          <Button
            className={TARGET_CLASS}
            disabled={adding.length === 0}
            onClick={() => setStep('series')}
          >
            Choose series
          </Button>
        ) : (
          <Button
            className={TARGET_CLASS}
            disabled={pending || chosen === undefined}
            onClick={() => runAdd(chosen!)}
          >
            Add
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

interface AddToSeriesChoices {
  readonly choices: AddChoices
  readonly use24h: boolean
  /** The viewer's IANA zone every start is printed in. */
  readonly timeZone: string
}

export interface AddToSeriesProviderProps extends AddToSeriesChoices {
  readonly children: React.ReactNode
}

function focusHeaderButton(): void {
  focusOrHeading(
    document.querySelector<HTMLElement>(`[${HEADER_BUTTON_ATTRIBUTE}]`),
    // Past chosen alone renders no Recurring group.
    document.getElementById(sectionId('recurring')),
    document.getElementById(sectionId('past')),
  )
}

/** Holds the page's one "Add to series" dialog, which its header and its rows open. */
export function AddToSeriesProvider({
  children,
  ...display
}: AddToSeriesProviderProps): React.JSX.Element {
  const { choices } = display
  const router = useRouter()
  const returnFocus = useReturnFocus()
  const { remember } = returnFocus
  const [open, setOpen] = React.useState(false)
  const [eventId, setEventId] = React.useState<string | null>(null)
  const [, startTransition] = React.useTransition()
  // Set by an add or its Undo, until the refreshed list arrives.
  const listChanged = React.useRef(false)

  const value = React.useMemo<AddToSeriesValue>(
    () => ({
      addable: new Set(choices.series.length === 0 ? [] : choices.events.map(({ id }) => id)),
      openAdd: (id) => {
        remember()
        setEventId(id)
        setOpen(true)
      },
    }),
    [choices, remember],
  )

  React.useEffect(() => {
    if (!listChanged.current) return
    listChanged.current = false
    if (focusFell()) focusHeaderButton()
  }, [choices])

  const undo = (mergeId: string): void => {
    startTransition(async () => {
      const result = await undoAddToSeries({ mergeId }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        toast.error(actionErrorText(result?.error, UNDO_FAILED))
        return
      }
      toast.success('Undone')
      listChanged.current = true
      router.refresh()
    })
  }

  const onAdded = (seriesTitle: string, mergeId: string): void => {
    setOpen(false)
    listChanged.current = true
    toast.success(`Added to “${seriesTitle}”`, {
      action: { label: 'Undo', onClick: () => undo(mergeId) },
    })
    router.refresh()
  }

  return (
    <AddToSeriesContext value={value}>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className={DIALOG_CLASS} onCloseAutoFocus={returnFocus.onCloseAutoFocus}>
          {open && (
            <AddFlow
              {...display}
              eventId={eventId}
              onDone={() => setOpen(false)}
              onAdded={onAdded}
            />
          )}
        </DialogContent>
      </Dialog>
    </AddToSeriesContext>
  )
}

/** "Add to series" in the page's header, offered while an event can be added to a series. */
export function AddToSeriesButton(): React.JSX.Element | null {
  const add = useAddToSeries()
  if (add === null || add.addable.size === 0) return null
  return (
    <Button
      variant="outline"
      className={TARGET_CLASS}
      onClick={() => add.openAdd(null)}
      {...{ [HEADER_BUTTON_ATTRIBUTE]: '' }}
    >
      <ListPlus className="size-4" aria-hidden />
      Add to series
    </Button>
  )
}
