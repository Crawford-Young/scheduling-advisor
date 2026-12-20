'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { logMeasureEntry } from '@/server/actions/measures'
import { actionErrorText } from '@/lib/goals/builder'
import type { MeasureView } from '@/lib/goals/view'
import { shiftDate } from '@/lib/day-rating'
import { MAX_BACKFILL_DAYS, MAX_ENTRY_NOTE } from '@/lib/schemas/goals'
import { Button, Input } from '@/lib/ui'
import { FormField, SELECT_CLASS, type FieldAria } from './form-field'

const MINUTES_PER_HOUR = 60
const ENTER_VALUE = 'Enter a value'
const NOT_NEGATIVE = 'Enter zero or more'
const SAVE_FAILED = 'Could not log the entry. Try again.'

type LoggedMeasure = Pick<MeasureView, 'id' | 'name' | 'dimension' | 'freeUnit' | 'inputUnit'>

interface MeasureLogFormProps {
  readonly measure: LoggedMeasure
  /** The viewer's local date from the server: the newest day an entry may name. */
  readonly today: string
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

// A number input's value is '' for anything unparsable, and the server
// range-checks what arrives, so blank and negative are the cases to name here.

/** A typed number: blank is missing, negative is refused. */
function parseAmount(text: string): Parsed {
  if (text === '') return { error: ENTER_VALUE }
  const value = Number(text)
  return value < 0 ? { error: NOT_NEGATIVE } : { value }
}

/** Hours and minutes as minutes; either may be blank, not both. */
function parseDuration(hours: string, minutes: string): Parsed {
  if (hours === '' && minutes === '') return { error: ENTER_VALUE, fields: ['hours', 'minutes'] }
  const h = Number(hours || 0)
  const m = Number(minutes || 0)
  const negative: DurationField[] = []
  if (h < 0) negative.push('hours')
  if (m < 0) negative.push('minutes')
  if (negative.length > 0) return { error: NOT_NEGATIVE, fields: negative }
  return { value: h * MINUTES_PER_HOUR + m }
}

function valueLabel(measure: LoggedMeasure): string {
  const unit = measure.inputUnit ?? measure.freeUnit
  return unit === null ? 'Value' : `Value (${unit})`
}

/** Logs one value for a measure on today or a day in the backfill window. */
export function MeasureLogForm({ measure, today }: MeasureLogFormProps): React.JSX.Element {
  const router = useRouter()
  const prefix = `log-${measure.id}`
  const [amount, setAmount] = React.useState('')
  const [hours, setHours] = React.useState('')
  const [minutes, setMinutes] = React.useState('')
  const [done, setDone] = React.useState('1')
  const [date, setDate] = React.useState(today)
  const [note, setNote] = React.useState('')
  const [fieldError, setFieldError] = React.useState<string | undefined>(undefined)
  const [faulty, setFaulty] = React.useState<readonly DurationField[]>([])
  const [formError, setFormError] = React.useState<string | null>(null)
  const [logged, setLogged] = React.useState(false)
  const [pending, startTransition] = React.useTransition()

  function parsed(): Parsed {
    if (measure.dimension === 'done') return { value: Number(done) }
    if (measure.dimension === 'duration') return parseDuration(hours, minutes)
    return parseAmount(amount)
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
      value: result.value,
      ...(measure.inputUnit === null ? {} : { unit: measure.inputUnit }),
      date,
      ...(trimmed === '' ? {} : { note: trimmed }),
    }
    startTransition(async () => {
      let saved: Awaited<ReturnType<typeof logMeasureEntry>>
      try {
        saved = await logMeasureEntry(input)
      } catch {
        saved = { error: SAVE_FAILED }
      }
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
      aria-label={`Log ${measure.name}`}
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
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1}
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
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1}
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
                type="number"
                inputMode={measure.dimension === 'count' ? 'numeric' : 'decimal'}
                min={0}
                step={measure.dimension === 'count' ? 1 : 'any'}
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
              min={shiftDate(today, -MAX_BACKFILL_DAYS)}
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
        <Button type="submit" disabled={pending}>
          Log
        </Button>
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
