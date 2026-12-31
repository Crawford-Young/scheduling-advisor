'use client'

import * as React from 'react'
import { flushSync } from 'react-dom'
import { useRouter } from 'next/navigation'
import { logMeasureEntry, saveMeasureEntryChanges } from '@/server/actions/measures'
import { UnsureSave } from '@/components/forms/unsure-save'
import { changedValues } from '@/lib/field-changes'
import { mayBeStored } from '@/lib/may-be-stored'
import { actionErrorText } from '@/lib/goals/builder'
import type { EntryView, MeasureView } from '@/lib/goals/view'
import { shiftDate } from '@/lib/day-rating'
import {
  ENTRY_SAVE_FAILED,
  MAX_BACKFILL_DAYS,
  MAX_ENTRY_NOTE,
  MAX_MEASURE_VALUE,
  canonicalEntryValue,
  type EntryUnit,
  type MeasureEntryChanges,
} from '@/lib/schemas/goals'
import { boxText, parseTypedNumber } from '@/lib/typed-number'
import { Input } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { UnsureLog } from './unsure-log'
import { FormField, SELECT_CLASS, type FieldAria } from './form-field'
import { noticeActionError } from '@/lib/action-error-notice'

const MINUTES_PER_HOUR = 60
const ENTER_VALUE = 'Enter a value'
const NOT_NEGATIVE = 'Enter zero or more'
const TOO_LARGE = `Enter a number below ${MAX_MEASURE_VALUE.toLocaleString('en-US')}`
const TOO_LONG = `Enter a duration below ${MAX_MEASURE_VALUE.toLocaleString('en-US')} minutes`
const ENTER_DATE = 'Enter a date'
const SAVE_FAILED = 'Could not log the entry. Try again.'
const EDIT_FAILED = 'Could not save the entry. Try again.'
/** Save while a save may or may not be stored: reachable and named, but it sends nothing. */
const UNSURE_SAVE_CLASS =
  'aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary'

/**
 * Measures whose last log has no clear answer, so far or for good. Kept outside
 * the form, since Back draws a new one over the list as it was; only in this
 * tab's memory, so a reload ends it.
 */
const unansweredLogs = new Set<string>()

export type LoggedMeasure = Pick<
  MeasureView,
  'id' | 'name' | 'dimension' | 'freeUnit' | 'inputUnit'
>
export type EditedEntry = Pick<EntryView, 'id' | 'date' | 'typed' | 'note'>

interface MeasureLogFormProps {
  readonly measure: LoggedMeasure
  /** The viewer's local date from the server: the newest day an entry may name. */
  readonly today: string
  /** Edits this entry (`saveMeasureEntryChanges`) instead of logging a new one. */
  readonly entry?: EditedEntry
  /** Called once an edit is saved, before the page refreshes. */
  readonly onSaved?: () => void
  /** An edit of this entry may or may not be stored: Save sends nothing until a reload. */
  readonly unsure?: boolean
  /** Told when an edit's save got no clear answer, so opening the entry again still says so. */
  readonly onUnsure?: () => void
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

/** The day and the note as saved: a blank note is none. */
interface DayAndNote {
  readonly date: string
  readonly note: string | null
}

// What the server would refuse is named here, so the field at fault can say it.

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
 * given an `entry`, sends what was changed in that entry's value, day and note.
 */
export function MeasureLogForm({
  measure,
  today,
  entry,
  onSaved,
  unsure = false,
  onUnsure,
  onPendingChange,
}: MeasureLogFormProps): React.JSX.Element {
  const router = useRouter()
  const prefix = entry === undefined ? `log-${measure.id}` : `edit-${entry.id}`
  const [opening] = React.useState(() => openingTexts(entry))
  const [opened] = React.useState<DayAndNote>(() => ({
    date: entry?.date ?? today,
    note: entry?.note ?? null,
  }))
  const [unknown, setUnknown] = React.useState(
    () => unsure || (entry === undefined && unansweredLogs.has(measure.id)),
  )
  const [amount, setAmount] = React.useState(opening.amount)
  const [hours, setHours] = React.useState(opening.hours)
  const [minutes, setMinutes] = React.useState(opening.minutes)
  const [done, setDone] = React.useState(opening.done)
  const [date, setDate] = React.useState(opened.date)
  const [note, setNote] = React.useState(opened.note ?? '')
  const [fieldError, setFieldError] = React.useState<string | undefined>(undefined)
  const [faulty, setFaulty] = React.useState<readonly DurationField[]>([])
  const [dateError, setDateError] = React.useState<string | undefined>(undefined)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [logged, setLogged] = React.useState(false)
  // A refusal with focus already on the field: moving focus would say nothing.
  const [repeat, setRepeat] = React.useState({ count: 0, say: false })
  const [pending, startTransition] = React.useTransition()

  React.useEffect(() => {
    onPendingChange?.(pending)
  }, [pending, onPendingChange])

  function valueTouched(): boolean {
    return (
      amount !== opening.amount ||
      hours !== opening.hours ||
      minutes !== opening.minutes ||
      done !== opening.done
    )
  }

  /** The server's limits on a value, so it is refused here instead. */
  function rangeError(value: number): string | null {
    if (value >= MAX_MEASURE_VALUE) return TOO_LARGE
    // Converts as the server does: some units only pass the limit once stored.
    const stored = canonicalEntryValue(measure.dimension, value, measure.inputUnit ?? undefined)
    return 'error' in stored ? stored.error : null
  }

  function parsed(): Parsed {
    const typed = read()
    if ('error' in typed) return typed
    const error = rangeError(typed.value)
    if (error === null) return typed
    if (measure.dimension !== 'duration') return { error }
    return { error: TOO_LONG, fields: tooLongBoxes() }
  }

  /** The box that is too big by itself; both when it takes the two together. */
  function tooLongBoxes(): readonly DurationField[] {
    const boxes: readonly DurationField[] = ['hours', 'minutes']
    const alone = {
      hours: parseDuration(hours, '0') as ParsedValue,
      minutes: parseDuration('0', minutes) as ParsedValue,
    }
    const big = boxes.filter((box) => alone[box].value >= MAX_MEASURE_VALUE)
    return big.length > 0 ? big : boxes
  }

  function read(): Parsed {
    if (measure.dimension === 'done') return { value: Number(done) }
    if (measure.dimension === 'duration') return parseDuration(hours, minutes)
    return parseAmount(amount)
  }

  /** Sends what was changed since the form opened; answers the refusal to show, if any. */
  async function saveChanges(changes: MeasureEntryChanges): Promise<string | null> {
    try {
      const saved = await saveMeasureEntryChanges(changes)
      if (!('error' in saved)) {
        onSaved?.()
        router.refresh()
        return null
      }
      if (saved.error !== ENTRY_SAVE_FAILED) return actionErrorText(saved.error, EDIT_FAILED)
    } catch (error) {
      noticeActionError(error)
      if (!mayBeStored(error)) return null
    }
    setUnknown(true)
    onUnsure?.()
    return null
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (unknown) return
    setLogged(false)
    setFormError(null)
    // A value left as it opened is not sent, so display rounding never moves it.
    const result = entry !== undefined && !valueTouched() ? null : parsed()
    const noDate = date === '' ? ENTER_DATE : undefined
    if ((result !== null && 'error' in result) || noDate !== undefined) {
      const refused = result !== null && 'error' in result ? result : undefined
      const form = event.currentTarget
      // Drawn at once, so the field has its error when focus reaches it.
      flushSync(() => {
        setFieldError(refused?.error)
        setFaulty(refused?.fields ?? [])
        setDateError(noDate)
      })
      const field = form.querySelector<HTMLElement>('[aria-invalid="true"]')!
      const say = field === document.activeElement
      setRepeat(({ count }) => ({ count: count + 1, say }))
      field.focus()
      return
    }
    setRepeat(({ count }) => ({ count, say: false }))
    setFieldError(undefined)
    setFaulty([])
    setDateError(undefined)
    const typed: DayAndNote = { date, note: note.trim() || null }
    const unit: { unit?: EntryUnit } = measure.inputUnit === null ? {} : { unit: measure.inputUnit }
    if (entry !== undefined) {
      const changes: MeasureEntryChanges = {
        id: entry.id,
        ...(result === null ? {} : { value: { amount: result.value, ...unit } }),
        ...changedValues(opened, typed),
      }
      startTransition(async () => setFormError(await saveChanges(changes)))
      return
    }
    const input = {
      measureId: measure.id,
      value: (result as ParsedValue).value,
      ...unit,
      date,
      ...(typed.note === null ? {} : { note: typed.note }),
    }
    startTransition(async () => {
      let saved: Awaited<ReturnType<typeof logMeasureEntry>>
      unansweredLogs.add(measure.id)
      try {
        saved = await logMeasureEntry(input)
      } catch (error) {
        noticeActionError(error)
        if (mayBeStored(error)) setUnknown(true)
        else unansweredLogs.delete(measure.id)
        return
      }
      if ('error' in saved && saved.error === ENTRY_SAVE_FAILED) {
        setUnknown(true)
        return
      }
      unansweredLogs.delete(measure.id)
      if ('error' in saved) {
        setFormError(actionErrorText(saved.error, SAVE_FAILED))
        return
      }
      setAmount('')
      setHours('')
      setMinutes('')
      setNote('')
      setLogged(true)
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
        <FormField id={`${prefix}-date`} label="Date" error={dateError}>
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
        <HeldButton
          type="submit"
          busy={pending}
          aria-disabled={unknown || undefined}
          className={unknown ? UNSURE_SAVE_CLASS : undefined}
        >
          {entry === undefined ? 'Log' : 'Save'}
        </HeldButton>
        <p role="status" className="text-muted-foreground text-sm">
          {logged ? 'Logged.' : ''}
        </p>
        {unknown && (entry === undefined ? <UnsureLog /> : <UnsureSave />)}
        {repeat.say && (
          <p role="alert" className="sr-only">
            <span key={repeat.count}>{fieldError ?? dateError}</span>
          </p>
        )}
        {formError !== null && (
          <p role="alert" className="text-destructive-text text-sm">
            {formError}
          </p>
        )}
      </div>
    </form>
  )
}
