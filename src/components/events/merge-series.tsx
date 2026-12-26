'use client'
// Merging series on the Events page (cybond-specs#57): "Merge series" picks two
// or more series, previews the merged week (its name, each day, the upcoming
// events that move and how many of them are fixed, or why the merge is
// refused), then merges with an Undo in its toast. A merged series keeps an
// "Undo merge" button on its row while its merge can still be undone; that one
// asks first, as it can come long after the merge. Focus never falls to the
// page as the list refreshes: it goes back to "Merge series", or to the merged
// row's "Undo merge" when "Merge series" is gone.
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Merge } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
} from '@/lib/ui'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { actionErrorText } from '@/lib/goals/builder'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { MAX_MERGE_SOURCES, MIN_MERGE_SOURCES, type MergedSharing } from '@/lib/series-merge'
import { formatSeriesDayLine } from '@/lib/series-pattern-words'
import { VISIBILITY_OPTIONS } from '@/lib/visibility-options'
import { mergeSeries, previewSeriesMerge, undoSeriesMerge } from '@/server/actions/series-merge'
import type { SeriesMergePreview } from '@/server/core/series-merge'
import { focusFell } from './focus-fell'

/** A series the person can pick to merge. */
export interface MergeCandidate {
  readonly id: string
  readonly title: string
}

export interface MergeSeriesButtonProps {
  /** The series on the list, in its order: the merge sends its picks in this order. */
  readonly series: readonly MergeCandidate[]
  readonly use24h: boolean
}

const PREVIEW_FAILED = 'Could not preview this merge.'
const MERGE_FAILED = 'Could not merge these series.'
const UNDO_FAILED = 'Could not undo the merge.'
const TARGET_CLASS = 'min-h-11'
// The preview grows with the week, so the dialog scrolls inside the screen.
const DIALOG_CLASS = `${DIALOG_GUTTER_CLASS} max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md`
/** Marks "Merge series", for a row's Undo merge to hand focus to. */
const MERGE_SERIES_ATTRIBUTE = 'data-merge-series'
/** Marks a row's Undo merge with its merge, for "Merge series" to hand focus to. */
const UNDO_MERGE_ATTRIBUTE = 'data-undo-merge'

function movingLine(moving: number): string {
  if (moving === 0) return 'No upcoming events move.'
  return moving === 1
    ? '1 upcoming event moves to the merged series.'
    : `${moving} upcoming events move to the merged series.`
}

function fixedLine(fixed: number): string {
  if (fixed === 0) return 'No fixed events move.'
  return fixed === 1
    ? '1 fixed event moves with them. Merging confirms its move.'
    : `${fixed} fixed events move with them. Merging confirms their move.`
}

function sharingLine(sharing: MergedSharing): string {
  const label = VISIBILITY_OPTIONS.find((option) => option.value === sharing.visibility)!.label
  const shown = (visible: boolean): string => (visible ? 'shown' : 'hidden')
  // Busy and private show a friend no place or description at all.
  const details =
    sharing.visibility === 'public' || sharing.visibility === 'friends'
      ? ` (place ${shown(sharing.locationVisible)}, description ${shown(sharing.descriptionVisible)})`
      : ''
  const why = sharing.mixed ? 'the strictest of the series merged' : 'as in each series'
  return `Sharing of upcoming sessions: ${label}${details}, ${why}.`
}

interface UndoMerge {
  readonly pending: boolean
  /** Undoes `mergeId`, calling `onUndone` once it is undone. */
  readonly undo: (mergeId: string, onUndone?: () => void) => void
}

/** Undoes a merge from its toast or its row, then refreshes the list. */
function useUndoMerge(): UndoMerge {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const undo = (mergeId: string, onUndone?: () => void): void => {
    startTransition(async () => {
      const result = await undoSeriesMerge({ mergeId }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        toast.error(actionErrorText(result?.error, UNDO_FAILED))
        // Refused, the row's "Undo merge" is out of date: the list says what still holds.
        if (result !== null) router.refresh()
        return
      }
      toast.success('Merge undone')
      onUndone?.()
      router.refresh()
    })
  }
  return { pending, undo }
}

export interface UndoMergeButtonProps {
  readonly mergeId: string
  /** The merged series' title, naming the button apart from other rows'. */
  readonly title: string
  /** Whether the merged series uses gear: only then does gear show under it. */
  readonly usesGear: boolean
}

/**
 * A merged series' "Undo merge", on its row while the merge can still be
 * undone. It asks first: sessions the merge moved go back with their changes,
 * and the merged series' own upcoming ones are made again, losing theirs. Events
 * added to it move under one of the series that come back. Gear
 * filed under the merged series shows under Other once the undo deletes it.
 */
export function UndoMergeButton({
  mergeId,
  title,
  usesGear,
}: UndoMergeButtonProps): React.JSX.Element {
  const { pending, undo } = useUndoMerge()
  const undone = React.useRef(false)

  // Undone, the row leaves the list with this button: focus goes to Merge series.
  React.useEffect(() => {
    const undoneNow = undone
    return () => {
      if (!undoneNow.current || !focusFell()) return
      document.querySelector<HTMLElement>(`[${MERGE_SERIES_ATTRIBUTE}]`)?.focus()
    }
  }, [])

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={TARGET_CLASS}
          aria-label={`Undo merge, ${title}`}
          disabled={pending}
          {...{ [UNDO_MERGE_ATTRIBUTE]: mergeId }}
        >
          Undo merge
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{`Undo merge of “${title}”?`}</AlertDialogTitle>
          <AlertDialogDescription>
            The series you merged come back. Sessions moved in the merge go back to their own
            series, changes included. Upcoming sessions the merged series made are made again, so
            changes to those are lost. Events you added to it move to one of the series that come
            back.
            {usesGear && ' Gear you added to it moves to Other.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="max-sm:gap-2">
          <AlertDialogCancel className={TARGET_CLASS}>Keep merged</AlertDialogCancel>
          <AlertDialogAction
            className={TARGET_CLASS}
            onClick={() =>
              undo(mergeId, () => {
                undone.current = true
              })
            }
          >
            Undo merge
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface PickStepProps {
  readonly series: readonly MergeCandidate[]
  readonly picked: ReadonlySet<string>
  readonly onPick: (id: string, checked: boolean) => void
}

function PickStep({ series, picked, onPick }: PickStepProps): React.JSX.Element {
  const id = React.useId()
  const full = picked.size >= MAX_MERGE_SOURCES
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1 text-sm font-medium">Series to merge</legend>
      {series.map((row) => (
        <div key={row.id} className="flex items-center gap-3">
          <Checkbox
            id={`${id}-${row.id}`}
            checked={picked.has(row.id)}
            disabled={full && !picked.has(row.id)}
            onCheckedChange={(next) => onPick(row.id, next === true)}
          />
          <Label
            htmlFor={`${id}-${row.id}`}
            className={`${TARGET_CLASS} flex flex-1 items-center wrap-anywhere`}
          >
            {row.title}
          </Label>
        </div>
      ))}
    </fieldset>
  )
}

interface PreviewStepProps {
  readonly preview: SeriesMergePreview
  readonly name: string
  readonly onName: (name: string) => void
  readonly use24h: boolean
}

function PreviewStep({ preview, name, onName, use24h }: PreviewStepProps): React.JSX.Element {
  const nameId = React.useId()
  const weekId = React.useId()
  return (
    <div className="space-y-4 text-sm wrap-anywhere">
      <div className="space-y-1">
        <Label htmlFor={nameId}>Name</Label>
        <Input
          id={nameId}
          value={name}
          maxLength={MAX_TITLE_LENGTH}
          onChange={(event) => onName(event.target.value)}
        />
      </div>
      <div className="space-y-1">
        <p id={weekId} className="font-medium">
          The merged week
        </p>
        <ul aria-labelledby={weekId} className="space-y-1">
          {preview.days.map((day) => {
            // Blank lines around the text would fill the two clamped ones.
            const description = day.description?.trim()
            return (
              <li key={`${day.weekday}-${day.startMinutes}-${day.sourceId}`}>
                {formatSeriesDayLine(day, use24h)}
                {description && (
                  <p className="text-muted-foreground line-clamp-2 whitespace-pre-line">
                    {description}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      </div>
      <div className="space-y-1">
        <p>{movingLine(preview.moving)}</p>
        <p>{fixedLine(preview.fixedMoving)}</p>
        <p>Past events and check-ins stay where they are and count toward the merged series.</p>
        <p>{`Colour, place and reminder come from “${preview.baseTitle}”.`}</p>
        <p>
          Tracking, fixed and gear are each on for the whole merged series if any of these series
          has it. If any has a weekly target, the targets add up, and a series without one adds its
          number of days. Events already planned keep their own tracking and fixed settings.
        </p>
        <p>{sharingLine(preview.sharing)}</p>
      </div>
      {preview.refusals.length > 0 && (
        <div role="alert" className="text-destructive-text space-y-1">
          <p className="font-medium">These series can’t be merged:</p>
          <ul className="list-disc space-y-1 pl-5">
            {preview.refusals.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

interface MergeFlowProps extends MergeSeriesButtonProps {
  readonly onDone: () => void
  readonly onMerged: (title: string, mergeId: string) => void
}

/** The dialog's two steps; mounted per opening, so each opening starts fresh. */
function MergeFlow({ series, use24h, onDone, onMerged }: MergeFlowProps): React.JSX.Element {
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set())
  const [preview, setPreview] = React.useState<SeriesMergePreview | null>(null)
  const [name, setName] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [pending, startTransition] = React.useTransition()
  const seriesIds = series.filter((row) => picked.has(row.id)).map((row) => row.id)
  const title = name.trim()
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  const step = preview === null ? 'pick' : 'preview'

  const shownStep = React.useRef(step)

  // Both steps share the dialog's scroll and buttons: each opens at its top,
  // with focus on the dialog and not on a button further down.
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

  const runPreview = (): void => {
    setError(null)
    startTransition(async () => {
      const result = await previewSeriesMerge({ seriesIds }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        setError(actionErrorText(result?.error, PREVIEW_FAILED))
        return
      }
      setPreview(result.data)
      setName(result.data.name)
    })
  }

  const runMerge = (): void => {
    setError(null)
    startTransition(async () => {
      const result = await mergeSeries({ seriesIds, title }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        setError(actionErrorText(result?.error, MERGE_FAILED))
        return
      }
      onMerged(title, result.data.mergeId)
    })
  }

  const back = (): void => {
    setError(null)
    setPreview(null)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={headingRef}>Merge series</DialogTitle>
        <DialogDescription>
          {preview === null
            ? 'Pick two or more series. Each one’s days become days of one series.'
            : 'Check the merged series, then merge. You can undo it until you change it.'}
        </DialogDescription>
      </DialogHeader>
      {preview === null ? (
        <PickStep series={series} picked={picked} onPick={onPick} />
      ) : (
        <PreviewStep preview={preview} name={name} onName={setName} use24h={use24h} />
      )}
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <DialogFooter className="max-sm:gap-2">
        {preview === null ? (
          <>
            <Button variant="outline" className={TARGET_CLASS} onClick={onDone}>
              Cancel
            </Button>
            <Button
              className={TARGET_CLASS}
              disabled={pending || seriesIds.length < MIN_MERGE_SOURCES}
              onClick={runPreview}
            >
              Preview
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" className={TARGET_CLASS} onClick={back}>
              Back
            </Button>
            <Button
              className={TARGET_CLASS}
              disabled={pending || title === '' || preview.refusals.length > 0}
              onClick={runMerge}
            >
              Merge
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  )
}

/** "Merge series" on the Events page, offered while two or more series are listed. */
export function MergeSeriesButton({
  series,
  use24h,
}: MergeSeriesButtonProps): React.JSX.Element | null {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const { undo } = useUndoMerge()
  const buttonRef = React.useRef<HTMLButtonElement>(null)
  // Where focus goes once the refreshed list arrives, if it fell to the page.
  const focusNext = React.useRef<(() => HTMLElement | null) | null>(null)

  React.useEffect(() => {
    const target = focusNext.current
    focusNext.current = null
    if (target !== null && focusFell()) target()?.focus()
  }, [series])

  if (series.length < MIN_MERGE_SOURCES) return null

  const onMerged = (title: string, mergeId: string): void => {
    setOpen(false)
    focusNext.current = () =>
      buttonRef.current ??
      document.querySelector<HTMLElement>(`[${UNDO_MERGE_ATTRIBUTE}="${mergeId}"]`)
    toast.success(`Merged into “${title}”`, {
      action: {
        label: 'Undo',
        onClick: () =>
          undo(mergeId, () => {
            focusNext.current = () => buttonRef.current
            if (focusFell()) buttonRef.current?.focus()
          }),
      },
    })
    router.refresh()
  }

  // Opened from code, not a Trigger: Radix would hand focus to the page.
  const onCloseAutoFocus = (event: Event): void => {
    if (buttonRef.current === null) return
    event.preventDefault()
    buttonRef.current.focus()
  }

  return (
    <>
      <Button
        ref={buttonRef}
        variant="outline"
        className={TARGET_CLASS}
        onClick={() => setOpen(true)}
        {...{ [MERGE_SERIES_ATTRIBUTE]: '' }}
      >
        <Merge className="size-4" aria-hidden />
        Merge series
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className={DIALOG_CLASS} onCloseAutoFocus={onCloseAutoFocus}>
          {open && (
            <MergeFlow
              series={series}
              use24h={use24h}
              onDone={() => setOpen(false)}
              onMerged={onMerged}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
