'use client'
// Merging series on the Events page (cybond-specs#57): "Merge series" picks two
// or more series, previews the merged week (its name, each day, the upcoming
// sessions that move and how many of them are fixed, or why the merge is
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
import { formatSeriesTiming } from '@/lib/pattern-label'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { MAX_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import {
  MAX_MERGE_SOURCES,
  MIN_MERGE_SOURCES,
  wordList,
  type MergedSharing,
  type ReplacedSettings,
} from '@/lib/series-merge'
import { weekdayName } from '@/lib/series-pattern-words'
import { cn } from '@/lib/utils'
import { VISIBILITY_OPTIONS } from '@/lib/visibility-options'
import { mergeSeries, previewSeriesMerge, undoSeriesMerge } from '@/server/actions/series-merge'
import type { SeriesMergePreview } from '@/server/core/series-merge'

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
/** A dialog taller than the screen scrolls inside itself, so its buttons can be reached. */
const DIALOG_CLASS = cn(DIALOG_GUTTER_CLASS, 'max-h-[85dvh] overflow-y-auto')
/** Space between the buttons where a phone stacks them; the row has its own. */
const FOOTER_CLASS = 'gap-2 sm:gap-0'
/** Marks "Merge series", for a row's Undo merge to hand focus to. */
const MERGE_SERIES_ATTRIBUTE = 'data-merge-series'
/** Marks a row's Undo merge with its merge, for "Merge series" to hand focus to. */
const UNDO_MERGE_ATTRIBUTE = 'data-undo-merge'

function movingLine({ moving, fixedMoving }: SeriesMergePreview): string {
  if (moving === 0) return 'No upcoming sessions move.'
  const moves =
    moving === 1
      ? '1 upcoming session moves to the merged series.'
      : `${moving} upcoming sessions move to the merged series.`
  if (fixedMoving === 0) return moves
  if (fixedMoving > 1) return `${moves} ${fixedMoving} are fixed and keep their day and time.`
  return `${moves} ${moving === 1 ? 'It' : '1'} is fixed and keeps its day and time.`
}

/** What the base's place and reminder change, or null when every series has the same. */
function changedSettings({ places, reminders }: ReplacedSettings): string | null {
  if (places.length === 0 && reminders.length === 0) return null
  if (places.length === 0) return `the reminder on ${wordList(reminders)}`
  if (reminders.length === 0) return `the place on ${wordList(places)}`
  const onPlaces = wordList(places)
  const onReminders = wordList(reminders)
  return onPlaces === onReminders
    ? `the place and reminder on ${onPlaces}`
    : `the place on ${onPlaces} and the reminder on ${onReminders}`
}

/** Where later sessions take their settings from, and which series that changes, if any. */
function settingsLine(replaced: ReplacedSettings): string {
  const changed = changedSettings(replaced)
  const from = `Sessions already planned keep their colour, place and reminder. Ones planned after the merge take them from ${replaced.base}.`
  return changed === null ? from : `${from} That changes ${changed}.`
}

function sharingLine(sharing: MergedSharing): string {
  const label = VISIBILITY_OPTIONS.find((option) => option.value === sharing.visibility)!.label
  const shown = (visible: boolean): string => (visible ? 'shown' : 'hidden')
  // Busy and private show a friend no place or description at all.
  const details =
    sharing.visibility === 'public' || sharing.visibility === 'friends'
      ? ` (place ${shown(sharing.locationVisible)}, description ${shown(sharing.descriptionVisible)})`
      : ''
  const why = sharing.mixed ? 'the strictest of each setting' : 'as in each series'
  return `Sharing for sessions that move and new ones: ${label}${details}, ${why}. A session with stricter sharing keeps it.`
}

/** Whether nothing on the page has focus, as when the focused control left it. */
function focusFell(): boolean {
  return document.activeElement === null || document.activeElement === document.body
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
 * undone. It asks first: sessions the merge moved go back with their changes
 * (looser sharing and flags the merge turned on aside), and the merged series' own upcoming ones are made
 * again without theirs, unless done or checked in. Gear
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
      <AlertDialogContent className={DIALOG_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Undo merge of “${title}”?`}</AlertDialogTitle>
          <AlertDialogDescription>
            The series you merged come back. Sessions moved in the merge go back to their own series
            with your changes, but tracking and fixed turn off again where the merge turned them on.
            Sharing you changed since the merge can come back stricter than before it. Upcoming
            sessions the merged series made are made again without your changes, unless done or
            checked in. Check-ins go back with their sessions.
            {usesGear && ` Gear you added to “${title}” moves to Other.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className={FOOTER_CLASS}>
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

/** Puts focus on a step, from the dialog's top: the step before may have been scrolled. */
function startStep(step: HTMLElement | null): void {
  step?.focus({ preventScroll: true })
  step?.closest('[role="dialog"]')?.scrollTo({ top: 0 })
}

interface PickStepProps {
  readonly series: readonly MergeCandidate[]
  readonly picked: ReadonlySet<string>
  readonly onPick: (id: string, checked: boolean) => void
  /** Back from the preview: focus lands here, as the button that had it is gone. */
  readonly returned: boolean
}

function PickStep({ series, picked, onPick, returned }: PickStepProps): React.JSX.Element {
  const id = React.useId()
  const step = React.useRef<HTMLFieldSetElement>(null)
  React.useEffect(() => {
    if (returned) startStep(step.current)
  }, [returned])
  const full = picked.size >= MAX_MERGE_SOURCES
  return (
    <fieldset ref={step} tabIndex={-1} className="space-y-1 outline-none">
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
  const headingId = React.useId()
  const step = React.useRef<HTMLDivElement>(null)
  const refused = preview.refusals.length > 0
  // Focus starts on the step, not on its Merge button or its name field.
  React.useEffect(() => startStep(step.current), [])
  return (
    <div
      ref={step}
      role="group"
      aria-labelledby={headingId}
      tabIndex={-1}
      className="space-y-4 text-sm outline-none"
    >
      <h3 id={headingId} className="sr-only">
        Merge preview
      </h3>
      {refused && (
        <div role="alert" className="text-destructive-text space-y-1">
          <p className="font-medium">These series can’t be merged:</p>
          <ul className="list-disc space-y-1 pl-5">
            {preview.refusals.map((reason, index) => (
              // Two series named alike can be refused in the same words.
              <li key={index}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={nameId}>Name</Label>
        <Input
          id={nameId}
          value={name}
          maxLength={MAX_TITLE_LENGTH}
          onChange={(event) => onName(event.target.value)}
        />
      </div>
      {preview.days.length > 0 && (
        <div className="space-y-1">
          <p id={weekId} className="font-medium">
            The merged week
          </p>
          <ul aria-labelledby={weekId} className="space-y-1">
            {preview.days.map((day) => (
              // Two series of a refused merge can share a weekday.
              <li key={`${day.weekday} ${day.sourceId}`}>
                {`${weekdayName(day.weekday)}: ${day.title}, ${formatSeriesTiming({ ...day, until: null }, use24h)}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!refused && (
        <div className="space-y-1">
          <p>{movingLine(preview)}</p>
          <p>
            Past sessions, and ones already done or checked in, stay where they are and count toward
            the merged series.
          </p>
          <p>{settingsLine(preview.replaced)}</p>
          {preview.keptMeasures.map(({ goal, measure, from }, index) => (
            // Two goals can share a title, and the list never changes in place.
            <p key={index}>{`“${goal}” asks for “${measure}” at check-in, from ${from}.`}</p>
          ))}
          <p>
            Tracking, fixed and gear are each on for the whole merged series, moving sessions
            included, if any of these series has it. If any has a weekly target, the targets add up
            (to at most {MAX_WEEKLY_TARGET}), and a series without one adds its number of days.
          </p>
          <p>{sharingLine(preview.sharing)}</p>
        </div>
      )}
    </div>
  )
}

/** The dialog's description: what this step asks for. */
function stepDescription(preview: SeriesMergePreview | null): string {
  if (preview === null) return 'Pick two or more series. Each one’s days become days of one series.'
  return preview.refusals.length > 0
    ? 'Nothing changes. Go back to pick other series, or change these first.'
    : 'Check the merged series, then merge. You can undo it until you change it, or a check-in changes its plan.'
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
  const [returned, setReturned] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [pending, startTransition] = React.useTransition()
  const seriesIds = series.filter((row) => picked.has(row.id)).map((row) => row.id)
  const title = name.trim()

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
    setReturned(true)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Merge series</DialogTitle>
        <DialogDescription>{stepDescription(preview)}</DialogDescription>
      </DialogHeader>
      {preview === null ? (
        <PickStep series={series} picked={picked} onPick={onPick} returned={returned} />
      ) : (
        <PreviewStep preview={preview} name={name} onName={setName} use24h={use24h} />
      )}
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      {/* Keyed: reused for the next step, Preview would keep focus as Merge. */}
      <DialogFooter className={FOOTER_CLASS}>
        {preview === null ? (
          <React.Fragment key="pick">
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
          </React.Fragment>
        ) : (
          <React.Fragment key="preview">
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
          </React.Fragment>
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
        <DialogContent
          className={cn(DIALOG_CLASS, 'sm:max-w-md')}
          onCloseAutoFocus={onCloseAutoFocus}
        >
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
