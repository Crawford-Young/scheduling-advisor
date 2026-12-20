'use client'

import * as React from 'react'
import type { DayRating } from '@/lib/day-rating'
import { DayNoteField } from './day-note-field'
import { RatingChoice } from './rating-choice'
import { useRatingPick } from './use-rating-pick'

// One day's 1-5 rating, saved on tap and clearable (cybond-specs#34): the
// Your days sheet and the yesterday card share it. Picking and saving is
// `useRatingPick`, shared with the calendar's evening card: one write in flight
// at a time, a failure puts the previous rating back and shows the error, and a
// rating changed elsewhere wins over the last tap.
//
// Once the day has a rating, its optional private note sits beside it
// (DayNoteField): the note lives on the rating's row, so there is none without
// a rating and clearing the rating removes it. A rating tap sends no `note`
// field (the server then leaves the saved note alone). The rating and the note
// share this editor's one status line and one alert, and never write at once.

export interface DayRatingEditorProps {
  /** The local date, `YYYY-MM-DD`; the server refuses one out of its window. */
  readonly date: string
  /** The day's saved rating, if any. */
  readonly rating: DayRating | null
  /** The day's saved private note, if any. */
  readonly note: string | null
  /** The radio group's accessible name, shown above it. */
  readonly label: string
  /** The day each rating names: "Rate <subject> N of 5". */
  readonly subject: string
}

export function DayRatingEditor({
  date,
  rating,
  note,
  label,
  subject,
}: DayRatingEditorProps): React.JSX.Element {
  const pick = useRatingPick(date, rating)

  return (
    <div className="space-y-1">
      {/* Visible prompt; the group carries the same text as its accessible name. */}
      <p aria-hidden="true" className="text-sm font-medium">
        {label}
      </p>
      <RatingChoice
        label={label}
        subject={subject}
        value={pick.shown}
        onChange={pick.rate}
        onClear={() => pick.rate(null)}
        busy={pick.busy}
      />
      {/* Always mounted, so a cleared rating never reads as the field going away. */}
      <DayNoteField
        date={date}
        rating={pick.shown}
        note={note}
        subject={subject}
        busy={pick.saving}
        cleared={pick.cleared}
        onSaving={pick.noteSaveStarted}
        onSaved={pick.noteSaveLanded}
        onEdited={pick.noteEdited}
      />
      <p aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
        {pick.status}
      </p>
      {/* Always mounted so it is a live region before text arrives; keyed so the
          same message twice is a new node, announced again. */}
      <p role="alert" className="text-destructive-text text-sm empty:hidden">
        {pick.error !== null && <span key={pick.error.id}>{pick.error.text}</span>}
      </p>
    </div>
  )
}
