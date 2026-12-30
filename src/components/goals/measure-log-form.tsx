'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { logMeasureEntry, updateMeasureEntry } from '@/server/actions/measures'
import { actionErrorText } from '@/lib/goals/builder'
import type { EntryView, MeasureView } from '@/lib/goals/view'
import { shiftDate } from '@/lib/day-rating'
import { MAX_BACKFILL_DAYS, MAX_ENTRY_NOTE, type EntryUnit } from '@/lib/schemas/goals'
import { boxText, parseTypedNumber } from '@/lib/typed-number'
import { CANONICAL_UNITS } from '@/lib/units'
import { Input } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { FormField, SELECT_CLASS, type FieldAria } from './form-field'
import { noticeActionError } from '@/lib/action-error-notice'

const MINUTES_PER_HOUR = 60
const ENTER_VALUE = 'Enter a value'
const NOT_NEGATIVE = 'Enter zero or more'
const SAVE_FAILED = 'Could not log the entry. Try again.'
const EDIT_FAILED = 'Could not save the entry. Try again.'

export type LoggedMeasure = Pick<
  MeasureView,
  'id' | 'name' | 'dimension' | 'freeUnit' | 'inputUnit'
>
export type EditedEntry = Pick<EntryView, 'id' | 'date' | 'value' | 'typed' | 'note'>

interface MeasureLogFormProps {
  readonly measure: LoggedMeasure
  /** The viewer's local date from the server: the newest day an entry may name. */
  readonly today: string
  /** Edits this entry (`updateMeasureEntry`) instead of logging a new one. */
  readonly entry?: EditedEntry
  /** Called once an edit is saved, before the page refreshes. */
  readonly onSaved?: () => void
  /** Told when a save starts and settles, so a dialog can stay open meanwhile. */
  readonly onPendingChange?: (pending: boolean) => void
}

/** What the value fields hold as the form opens: empty to log, the entry's own to edit. */
interface ValueTexts {
  readonly amount: string
  readonly hours: string
  readonly minutes: string
  readonly done: string
}

function openingTexts(entry: EditedEntry | undefined): ValueTexts {
  if (entry === undefined) return { amount: '', hours: '', minutes: '', done: '1' }
  const { typed } = entry
  return {
    amount: boxText(typed),
    hours: String(Math.floor(typed / MINUTES_PER_HOUR)),
    minutes: boxText(typed % MINUTES_PER_HOUR),
    done: String(typed),
  }
}

interface ParsedValue {
  readonly value: number
}

type DurationField = 'hours' | 'minutes'

interface ParsedError {
  readonly error: string
  /** For a duration, the boxes at fault: the error is tied to these only. */
  readonly fields?: readonly DurationField[]
}

type Parsed = ParsedValue | ParsedError

/** The value an entry is saved with, and its unit when the measure has one. */
interface SentValue {
  readonly value: number
  readonly unit?: EntryUnit
}

// The server range-checks what arrives, so blank, unreadable and negative are
// the cases to name here.

/** A typed number: blank is missing, negative is refused. */
function parseAmount(text: string): Parsed {
  if (text.trim() === '') return { error: ENTER_VALUE }
  const parsed = parseTypedNumber(text)
  if ('error' in parsed) return parsed
  return parsed.value < 0 ? { error: NOT_NEGATIVE } : parsed
}

/** Hours and minutes as minutes; either may be blank, not both. */
function parseDuration(hours: string, minutes: string): Parsed {
  if (hours.trim() === '' && minutes.trim() === '')
    return { error: ENTER_VALUE, fields: ['hours', 'minutes'] }
  const h = parseTypedNumber(hours.trim() || '0')
  const m = parseTypedNumber(minutes.trim() || '0')
  if ('error' in h) return { error: h.error, fields: ['hours'] }
  if ('error' in m) return { error: m.error, fields: ['minutes'] }
  const negative: DurationField[] = []
  if (h.value < 0) negative.push('hours')
  if (m.value < 0) negative.push('minutes')
  if (negative.length > 0) return { error: NOT_NEGATIVE, fields: negative }
  return { value: h.value * MINUTES_PER_HOUR + m.value }
}

function valueLabel(measure: LoggedMeasure): string {
  const unit = measure.inputUnit ?? measure.freeUnit
  return unit === null ? 'Value' : `Value (${unit})`
}

/**
 * Logs one value for a measure on today or a day in the backfill window, or,
 * given an `entry`, edits that entry's value, day and note.
 */
export function MeasureLogForm({
  measure,
  today,
  entry,
  onSaved,
  onPendingChange,
}: MeasureLogFormProps): React.JSX.Element {
  const router = useRouter()
  const prefix = entry === undefined ? `log-${measure.id}` : `edit-${entry.id}`
  const [opening] = React.useState(() => openingTexts(entry))
  const [amount, setAmount] = React.useState(opening.amount)
  const [hours, setHours] = React.useState(opening.hours)
  const [minutes, setMinutes] = React.useState(opening.minutes)
  const [done, setDone] = React.useState(opening.done)
  const [date, setDate] = React.useState(entry?.date ?? today)
  const [note, setNote] = React.useState(entry?.note ?? '')
  const [fieldError, setFieldError] = React.useState<string | undefined>(undefined)
  const [faulty, setFaulty] = React.useState<readonly DurationField[]>([])
  const [formError, setFormError] = React.useState<string | null>(null)
  const [logged, setLogged] = React.useState(false)
  const [pending, startTransition] = React.useTransition()

  React.useEffect(() => {
    onPendingChange?.(pending)
  }, [pending, onPendingChange])

  function parsed(): Parsed {
    if (measure.dimension === 'done') return { value: Number(done) }
    if (measure.dimension === 'duration') return parseDuration(hours, minutes)
    return parseAmount(amount)
  }

  /**
   * The value to send. An edit that left the value fields as they opened sends
   * the stored value (in its canonical unit, `CANONICAL_UNITS`), so display rounding
   * never moves it.
   */
  function sent(result: ParsedValue): SentValue {
    const untouched =
      amount === opening.amount &&
      hours === opening.hours &&
      minutes === opening.minutes &&
      done === opening.done
    if (entry !== undefined && untouched) {
      if (measure.inputUnit === null) return { value: entry.value }
      const stored =
        measure.dimension === 'mass' ? CANONICAL_UNITS.massUnit : CANONICAL_UNITS.distanceUnit
      return { value: entry.value, unit: stored }
    }
    return measure.inputUnit === null
      ? { value: result.value }
      : { value: result.value, unit: measure.inputUnit }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    setLogged(false)
    setFormError(null)
    const result = parsed()
    if ('error' in result) {
      setFieldError(result.error)
      setFaulty(result.fields ?? [])
      return
    }
    setFieldError(undefined)
    setFaulty([])
    const trimmed = note.trim()
    const input = {
      measureId: measure.id,
      ...sent(result),
      date,
      ...(trimmed === '' ? {} : { note: trimmed }),
    }
    const failed = entry === undefined ? SAVE_FAILED : EDIT_FAILED
    startTransition(async () => {
      let saved: Awaited<ReturnType<typeof logMeasureEntry>>
      try {
        saved =
          entry === undefined
            ? await logMeasureEntry(input)
            : await updateMeasureEntry({ id: entry.id, ...input })
      } catch (error) {
        noticeActionError(error)
        saved = { error: failed }
      }
      if ('error' in saved) {
        setFormError(actionErrorText(saved.error, failed))
        return
      }
      if (entry === undefined) {
        setAmount('')
        setHours('')
        setMinutes('')
        setNote('')
        setLogged(true)
      } else {
        onSaved?.()
      }
      router.refresh()
    })
  }

  const earliest = shiftDate(today, -MAX_BACKFILL_DAYS)

  const durationErrorId = `${prefix}-duration-error`
  /** Ties the one duration error line to the boxes at fault only. */
  function durationAria(field: DurationField): Omit<FieldAria, 'id'> {
    return faulty.includes(field)
      ? { 'aria-invalid': true, 'aria-describedby': durationErrorId }
      : {}
  }

  return (
    <form
      noValidate
      aria-label={entry === undefined ? `Log ${measure.name}` : `Edit ${measure.name} entry`}
      onSubmit={handleSubmit}
      className="space-y-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {measure.dimension === 'done' && (
          <FormField id={`${prefix}-done`} label="Result">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={done}
                onChange={(e) => setDone(e.target.value)}
              >
                <option value="1">Done</option>
                <option value="0">Not done</option>
              </select>
            )}
          </FormField>
        )}
        {measure.dimension === 'duration' && (
          <fieldset className="min-w-0 space-y-2">
            <legend className="text-sm font-medium">Duration</legend>
            <div className="grid grid-cols-2 gap-4">
              <FormField id={`${prefix}-hours`} label="Hours">
                {(aria) => (
                  <Input
                    {...aria}
                    {...durationAria('hours')}
                    inputMode="numeric"
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                  />
                )}
              </FormField>
              <FormField id={`${prefix}-minutes`} label="Minutes">
                {(aria) => (
                  <Input
                    {...aria}
                    {...durationAria('minutes')}
                    inputMode="numeric"
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                  />
                )}
              </FormField>
            </div>
            {faulty.length > 0 && (
              <p id={durationErrorId} className="text-destructive-text text-sm">
                {fieldError}
              </p>
            )}
          </fieldset>
        )}
        {measure.dimension !== 'done' && measure.dimension !== 'duration' && (
          <FormField id={`${prefix}-value`} label={valueLabel(measure)} error={fieldError}>
            {(aria) => (
              <Input
                {...aria}
                inputMode={measure.dimension === 'count' ? 'numeric' : 'decimal'}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            )}
          </FormField>
        )}
        <FormField id={`${prefix}-date`} label="Date">
          {(aria) => (
            <Input
              {...aria}
              type="date"
              // An entry kept on an older day may still be saved there.
              min={entry !== undefined && entry.date < earliest ? entry.date : earliest}
              max={today}
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          )}
        </FormField>
      </div>
      <FormField id={`${prefix}-note`} label="Note (optional)">
        {(aria) => (
          <Input
            {...aria}
            maxLength={MAX_ENTRY_NOTE}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        )}
      </FormField>
      <div className="flex flex-wrap items-center gap-3">
        <HeldButton type="submit" busy={pending}>
          {entry === undefined ? 'Log' : 'Save'}
        </HeldButton>
        <p role="status" className="text-muted-foreground text-sm">
          {logged ? 'Logged.' : ''}
        </p>
        {formError !== null && (
          <p role="alert" className="text-destructive-text text-sm">
            {formError}
          </p>
        )}
      </div>
    </form>
  )
}
