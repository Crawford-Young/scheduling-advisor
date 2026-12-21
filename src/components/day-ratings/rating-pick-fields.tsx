'use client'

import * as React from 'react'
import type { RatingPick } from './use-rating-pick'
import { DayNoteField } from './day-note-field'
import { RatingChoice } from './rating-choice'

// The one rating-pick surface (#239): the visible prompt, the 1-5 choice, the
// day's note once rated, and the shared status line and alert. DayRatingEditor
// (the Your days sheet, the yesterday card) and the calendar's CheckInPrompt
// both render it. The host owns `useRatingPick` and passes the result in, so a
// host that hides itself (the calendar card) keeps its write state.

export interface RatingPickFieldsProps {
  readonly pick: RatingPick
  /** The local date, `YYYY-MM-DD`. */
  readonly date: string
  /** The day's saved private note, if any. */
  readonly note: string | null
  /** The radio group's accessible name, shown above it. */
  readonly label: string
  /** The day each rating names: "Rate <subject> N of 5". */
  readonly subject: string
  /** Offer "Clear rating" once the day is rated. */
  readonly clearable?: boolean
  readonly className?: string
}

export function RatingPickFields({
  pick,
  date,
  note,
  label,
  subject,
  clearable = false,
  className,
}: RatingPickFieldsProps): React.JSX.Element {
  return (
    <div data-slot="rating-pick" className={className}>
      {/* Visible prompt; the group carries the same text as its accessible name. */}
      <p aria-hidden="true" className="text-sm font-medium">
        {label}
      </p>
      <RatingChoice
        label={label}
        subject={subject}
        value={pick.shown}
        onChange={pick.rate}
        onClear={clearable ? () => pick.rate(null) : undefined}
        busy={pick.busy}
      />
      {/* Always mounted, so a cleared rating never reads as the field going away. */}
      <DayNoteField
        key={date}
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
