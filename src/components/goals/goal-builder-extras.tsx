'use client'

import * as React from 'react'
import type { DroppedTarget } from '@/lib/goals/compose'
import { GOAL_TEMPLATES, type HabitSuggestion } from '@/lib/goals/templates'
import type { TemplateKey } from '@/lib/schemas/goals'
import { cn } from '@/lib/utils'
import { Button, Checkbox, Label } from '@/lib/ui'

// The goal builder's template parts (cybond-specs#39 slice 3): the "Start
// from" menu, the notes about what a composition still needs or left out, and
// the opt-out list of what a saved template goal adds. The edit form adds the
// "move checkpoints" choice.

const LEGEND_CLASS = 'px-1 text-base font-semibold'

interface TemplatePickerProps {
  readonly selected: readonly TemplateKey[]
  /** Whether an unpicked template can no longer be added (the target cap). */
  readonly isFull: (key: TemplateKey) => boolean
  readonly onToggle: (key: TemplateKey) => void
  readonly onBlank: () => void
}

// Tinted, so the form's submit button keeps the only solid fill.
// The outline variant's solid hover would make an unpicked pill look picked.
const PILL_CLASS = 'hover:bg-surface-raised hover:text-foreground'
const PICKED_CLASS =
  'bg-accent-subtle text-accent-text border-accent-text hover:bg-accent-subtle hover:text-accent-text hover:border-accent-text'

/** Templates as toggle buttons: any number combine; "Start blank" clears the form. */
export function TemplatePicker({
  selected,
  isFull,
  onToggle,
  onBlank,
}: TemplatePickerProps): React.JSX.Element {
  return (
    <fieldset className="space-y-3">
      <legend className={LEGEND_CLASS}>Start from</legend>
      <p className="text-muted-foreground text-sm">
        Pick one or more to fill the form in. You can change everything afterwards.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          className={cn(PILL_CLASS, selected.length === 0 && PICKED_CLASS)}
          aria-pressed={selected.length === 0}
          onClick={onBlank}
        >
          Start blank
        </Button>
        {GOAL_TEMPLATES.map((template) => {
          const picked = selected.includes(template.key)
          return (
            <Button
              key={template.key}
              type="button"
              variant="outline"
              className={cn(PILL_CLASS, picked && PICKED_CLASS)}
              aria-pressed={picked}
              disabled={!picked && isFull(template.key)}
              onClick={() => onToggle(template.key)}
            >
              {template.label}
            </Button>
          )
        })}
      </div>
    </fieldset>
  )
}

interface BuilderNotesProps {
  readonly needed: readonly string[]
  readonly dropped: readonly DroppedTarget[]
}

/** What the person still has to enter, and which template targets were left out. */
export function BuilderNotes({ needed, dropped }: BuilderNotesProps): React.JSX.Element | null {
  if (needed.length === 0 && dropped.length === 0) return null
  return (
    <div className="bg-muted space-y-3 rounded-lg p-4 text-sm">
      {needed.length > 0 && (
        <div className="space-y-1">
          <p id="goal-needed" className="font-semibold">
            Still needed
          </p>
          <ul aria-labelledby="goal-needed" className="list-disc pl-5">
            {needed.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </div>
      )}
      {dropped.length > 0 && (
        <div className="space-y-1">
          <p id="goal-dropped" className="font-semibold">
            Left out
          </p>
          <ul aria-labelledby="goal-dropped" className="list-disc pl-5">
            {dropped.map((target) => (
              <li key={`${target.templateKey}.${target.label}`}>
                {`${target.label}. ${target.reason}`}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

interface AlsoAddProps {
  /** The done event's title; null when the goal has no event to add. */
  readonly eventTitle: string | null
  readonly addEvent: boolean
  readonly onAddEvent: (add: boolean) => void
  readonly habits: readonly HabitSuggestion[]
  /** Titles of the habits the person unticked. */
  readonly skipped: ReadonlySet<string>
  readonly onHabit: (title: string, add: boolean) => void
}

/** What saving also adds, each ticked by default and each the person's to untick. */
export function AlsoAdd({
  eventTitle,
  addEvent,
  onAddEvent,
  habits,
  skipped,
  onHabit,
}: AlsoAddProps): React.JSX.Element | null {
  if (eventTitle === null && habits.length === 0) return null
  return (
    <fieldset className="rounded-lg border p-4">
      <legend className={LEGEND_CLASS}>Also add</legend>
      {eventTitle !== null && (
        <Choice
          id="goal-add-event"
          label={`Add the event “${eventTitle}” on the target date`}
          checked={addEvent}
          onChange={onAddEvent}
        />
      )}
      {habits.map((habit, index) => (
        <Choice
          key={habit.title}
          id={`goal-add-habit-${index}`}
          label={`Add the habit “${habit.title}”`}
          checked={!skipped.has(habit.title)}
          onChange={(add) => onHabit(habit.title, add)}
        />
      ))}
    </fieldset>
  )
}

interface MoveCheckpointsProps {
  /** How far the target date moved; negative when it is now earlier. Never 0. */
  readonly days: number
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
}

const MOVE_NOTE_ID = 'goal-move-checkpoints-note'

/**
 * The edit form's one question when a milestone's date moves: whether the
 * checkpoints still on their saved dates follow. Off by default, so a due date
 * never moves unasked; shown only while there is such a checkpoint.
 */
export function MoveCheckpoints({
  days,
  checked,
  onChange,
}: MoveCheckpointsProps): React.JSX.Element {
  const count = Math.abs(days)
  const moved = `${count} ${count === 1 ? 'day' : 'days'} ${days > 0 ? 'later' : 'earlier'}`
  return (
    <div className="bg-muted rounded-lg px-4 py-2 text-sm">
      <Choice
        id="goal-move-checkpoints"
        label="Move checkpoints by the same number of days"
        describedBy={MOVE_NOTE_ID}
        checked={checked}
        onChange={onChange}
      />
      {/* Indented to the label's text (checkbox + gap), with air under a label that wraps. */}
      <p id={MOVE_NOTE_ID} className="pt-1 pb-2 pl-7">
        {`The target date moves ${moved}. Ticked, each checkpoint still on its saved date moves with it; one you added or re-dated here stays as typed. Unticked, every checkpoint keeps its due date.`}
      </p>
    </div>
  )
}

interface DoneEventNoteProps {
  /** The linked done event's title. */
  readonly title: string
}

/**
 * The edit form's word on a milestone's linked done event when the target date
 * moves: the link stays and the event keeps its own date (#279).
 */
export function DoneEventStays({ title }: DoneEventNoteProps): React.JSX.Element {
  return (
    <p className="bg-muted rounded-lg px-4 py-2 text-sm">
      {`“${title}” stays this goal’s done event and keeps its own date: moving the target date does not move it. If the day changed too, move the event on the calendar.`}
    </p>
  )
}

/**
 * The edit form's word on a milestone's linked done event when the goal is
 * made ongoing: saving unlinks it (an ongoing goal has none), and the event
 * itself stays on the calendar (#279).
 */
export function DoneEventDropped({ title }: DoneEventNoteProps): React.JSX.Element {
  return (
    <p className="bg-muted rounded-lg px-4 py-2 text-sm">
      {`“${title}” stops being this goal’s done event when you save: only a milestone has one. The event stays on your calendar.`}
    </p>
  )
}

interface ChoiceProps {
  readonly id: string
  readonly label: string
  readonly describedBy?: string
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
}

function Choice({ id, label, describedBy, checked, onChange }: ChoiceProps): React.JSX.Element {
  return (
    <div className="flex min-h-10 items-center gap-3">
      <Checkbox
        id={id}
        aria-describedby={describedBy}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
      />
      <Label htmlFor={id} className="flex min-h-10 flex-1 items-center leading-snug">
        {label}
      </Label>
    </div>
  )
}
