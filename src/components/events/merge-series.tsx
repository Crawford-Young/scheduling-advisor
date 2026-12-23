'use client'
// Merging series on the Events page (cybond-specs#57): "Merge series" picks two
// or more series, previews the merged week (its name, each day, the upcoming
// events that move and how many of them are fixed, or why the merge is
// refused), then merges with an Undo in its toast. A merged series keeps an
// "Undo merge" button on its row while its merge can still be undone.
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Merge } from 'lucide-react'
import {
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
import { actionErrorText } from '@/lib/goals/builder'
import { formatSeriesTiming } from '@/lib/pattern-label'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { MAX_MERGE_SOURCES, MIN_MERGE_SOURCES } from '@/lib/series-merge'
import { weekdayName } from '@/lib/series-pattern-words'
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

interface UndoMerge {
  readonly pending: boolean
  readonly undo: (mergeId: string) => void
}

/** Undoes a merge from its toast or its row, then refreshes the list. */
function useUndoMerge(): UndoMerge {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const undo = (mergeId: string): void => {
    startTransition(async () => {
      const result = await undoSeriesMerge({ mergeId }).catch(noticeElse(null))
      if (result === NOTICED) return
      if (result === null || 'error' in result) {
        toast.error(actionErrorText(result?.error, UNDO_FAILED))
        return
      }
      toast.success('Merge undone')
      router.refresh()
    })
  }
  return { pending, undo }
}

export interface UndoMergeButtonProps {
  readonly mergeId: string
  /** The merged series' title, naming the button apart from other rows'. */
  readonly title: string
}

/** A merged series' "Undo merge", on its row while the merge can still be undone. */
export function UndoMergeButton({ mergeId, title }: UndoMergeButtonProps): React.JSX.Element {
  const { pending, undo } = useUndoMerge()
  return (
    <Button
      variant="outline"
      size="sm"
      className={TARGET_CLASS}
      aria-label={`Undo merge, ${title}`}
      disabled={pending}
      onClick={() => undo(mergeId)}
    >
      Undo merge
    </Button>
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
    <div className="space-y-4 text-sm">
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
          {preview.days.map((day) => (
            <li key={`${day.weekday}-${day.startMinutes}-${day.sourceId}`}>
              {`${weekdayName(day.weekday)}: ${day.title}, ${formatSeriesTiming({ ...day, until: null }, use24h)}`}
            </li>
          ))}
        </ul>
      </div>
      <div className="space-y-1">
        <p>{movingLine(preview.moving)}</p>
        <p>{fixedLine(preview.fixedMoving)}</p>
        <p>Past events and check-ins stay where they are and count toward the merged series.</p>
        <p>{`Colour, place, sharing and reminder come from “${preview.baseTitle}”.`}</p>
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
        <DialogTitle>Merge series</DialogTitle>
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
      <DialogFooter>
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
  if (series.length < MIN_MERGE_SOURCES) return null

  const onMerged = (title: string, mergeId: string): void => {
    setOpen(false)
    toast.success(`Merged into “${title}”`, {
      action: { label: 'Undo', onClick: () => undo(mergeId) },
    })
    router.refresh()
  }

  return (
    <>
      <Button variant="outline" className={TARGET_CLASS} onClick={() => setOpen(true)}>
        <Merge className="size-4" aria-hidden />
        Merge series
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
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
