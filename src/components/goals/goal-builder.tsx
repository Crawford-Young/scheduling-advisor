'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Plus, Trash2 } from 'lucide-react'
import { createGoal } from '@/server/actions/goals'
import {
  NEW_MEASURE,
  actionErrorText,
  buildGoalInput,
  draftUnit,
  newTargetDraft,
  readsEachEntry,
  takesDueDate,
  type DraftErrors,
  type ExistingMeasure,
  type TargetDraft,
} from '@/lib/goals/builder'
import {
  GOAL_AGGREGATIONS,
  GOAL_MEASURE_DIMENSIONS,
  GOAL_TARGET_WINDOWS,
  MAX_GOAL_TITLE,
  MAX_TARGETS_PER_GOAL,
  SLICE_1_TARGET_KINDS,
} from '@/lib/schemas/goals'
import type { MeasureDimension, UnitPrefs } from '@/lib/units'
import { Button, Input } from '@/lib/ui'
import { FormField, SELECT_CLASS } from './form-field'

const KIND_LABEL: Readonly<Record<TargetDraft['kind'], string>> = {
  reach: 'Reach a value',
  change: 'Change by an amount',
  above: 'Stay at or above',
  below: 'Stay at or below',
  range: 'Stay within a range',
}
const WINDOW_LABEL: Readonly<Record<TargetDraft['window'], string>> = {
  entry: 'Each entry',
  day: 'Per day',
  week: 'Per week',
  month: 'Per month',
}
const AGGREGATION_LABEL: Readonly<Record<TargetDraft['aggregation'], string>> = {
  latest: 'Latest value',
  sum: 'Total',
  avg: 'Average',
  min: 'Lowest',
  max: 'Highest',
  count: 'Number of entries',
}
const DIMENSION_LABEL: Readonly<Record<MeasureDimension, string>> = {
  mass: 'Weight',
  distance: 'Distance',
  duration: 'Time (minutes)',
  count: 'Count',
  free: 'Number with my own unit',
  done: 'Done or not',
}

interface GoalBuilderProps {
  readonly measures: readonly ExistingMeasure[]
  readonly prefs: UnitPrefs
  /** The viewer's local date: the earliest due date offered. */
  readonly today: string
}

/** Builds an ongoing goal: a title and up to MAX_TARGETS_PER_GOAL numeric targets. */
export function GoalBuilder({ measures, prefs, today }: GoalBuilderProps): React.JSX.Element {
  const router = useRouter()
  const nextKey = React.useRef(1)
  const [title, setTitle] = React.useState('')
  const [drafts, setDrafts] = React.useState<TargetDraft[]>([newTargetDraft('t0')])
  const [errors, setErrors] = React.useState<DraftErrors>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [pending, startTransition] = React.useTransition()

  function update(key: string, patch: Partial<TargetDraft>): void {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)))
  }

  function addTarget(): void {
    const key = `t${nextKey.current}`
    nextKey.current += 1
    setDrafts((prev) => [...prev, newTargetDraft(key)])
  }

  function removeTarget(key: string): void {
    setDrafts((prev) => prev.filter((d) => d.key !== key))
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const built = buildGoalInput(title, drafts, measures, prefs, () => crypto.randomUUID())
    if ('errors' in built) {
      setErrors(built.errors)
      setFormError('Check the highlighted fields.')
      return
    }
    setErrors({})
    setFormError(null)
    startTransition(async () => {
      const result = await createGoal(built.input)
      if ('error' in result) {
        setFormError(actionErrorText(result.error, 'Could not save the goal. Try again.'))
        return
      }
      router.push(`/goals/${result.data.id}`)
    })
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="space-y-6">
      <FormField id="goal-title" label="Title" error={errors.title}>
        {(aria) => (
          <Input
            {...aria}
            value={title}
            maxLength={MAX_GOAL_TITLE}
            onChange={(e) => setTitle(e.target.value)}
          />
        )}
      </FormField>
      {drafts.map((draft, index) => (
        <TargetFields
          key={draft.key}
          index={index}
          draft={draft}
          measures={measures}
          prefs={prefs}
          today={today}
          errors={errors}
          onChange={(patch) => update(draft.key, patch)}
          onRemove={drafts.length > 1 ? () => removeTarget(draft.key) : undefined}
        />
      ))}
      <div className="flex flex-wrap items-center gap-3">
        {drafts.length < MAX_TARGETS_PER_GOAL && (
          <Button type="button" variant="outline" onClick={addTarget}>
            <Plus aria-hidden="true" />
            Add target
          </Button>
        )}
        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : 'Create goal'}
        </Button>
      </div>
      {formError !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {formError}
        </p>
      )}
    </form>
  )
}

interface TargetFieldsProps {
  readonly index: number
  readonly draft: TargetDraft
  readonly measures: readonly ExistingMeasure[]
  readonly prefs: UnitPrefs
  readonly today: string
  readonly errors: DraftErrors
  readonly onChange: (patch: Partial<TargetDraft>) => void
  readonly onRemove: (() => void) | undefined
}

function TargetFields({
  index,
  draft,
  measures,
  prefs,
  today,
  errors,
  onChange,
  onRemove,
}: TargetFieldsProps): React.JSX.Element {
  const id = (field: string): string => `${draft.key}-${field}`
  const error = (field: string): string | undefined => errors[`${draft.key}.${field}`]
  const unit = draftUnit(draft, measures, prefs)
  const withUnit = (label: string): string => (unit === '' ? label : `${label} (${unit})`)
  const valueLabel = draft.kind === 'change' ? 'Amount' : draft.kind === 'range' ? 'Low' : 'Value'

  return (
    <fieldset className="space-y-4 rounded-lg border p-4">
      <legend className="px-1 text-base font-semibold">{`Target ${index + 1}`}</legend>
      {onRemove !== undefined && (
        <div className="flex justify-end">
          <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
            <Trash2 aria-hidden="true" />
            {`Remove target ${index + 1}`}
          </Button>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id={id('measure')} label="Measure" error={error('measure')}>
          {(aria) => (
            <select
              {...aria}
              className={SELECT_CLASS}
              value={draft.measure}
              onChange={(e) => onChange({ measure: e.target.value })}
            >
              <option value={NEW_MEASURE}>New measure</option>
              {measures.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          )}
        </FormField>
        <FormField id={id('label')} label="Target name (optional)">
          {(aria) => (
            <Input
              {...aria}
              value={draft.label}
              onChange={(e) => onChange({ label: e.target.value })}
            />
          )}
        </FormField>
        {draft.measure === NEW_MEASURE && (
          <>
            <FormField id={id('newName')} label="Measure name" error={error('newName')}>
              {(aria) => (
                <Input
                  {...aria}
                  value={draft.newName}
                  onChange={(e) => onChange({ newName: e.target.value })}
                />
              )}
            </FormField>
            <FormField id={id('newDimension')} label="It measures">
              {(aria) => (
                <select
                  {...aria}
                  className={SELECT_CLASS}
                  value={draft.newDimension}
                  onChange={(e) => onChange({ newDimension: e.target.value as MeasureDimension })}
                >
                  {GOAL_MEASURE_DIMENSIONS.map((d) => (
                    <option key={d} value={d}>
                      {DIMENSION_LABEL[d]}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            {draft.newDimension === 'free' && (
              <FormField id={id('newFreeUnit')} label="Unit" error={error('newFreeUnit')}>
                {(aria) => (
                  <Input
                    {...aria}
                    value={draft.newFreeUnit}
                    onChange={(e) => onChange({ newFreeUnit: e.target.value })}
                  />
                )}
              </FormField>
            )}
          </>
        )}
        <FormField id={id('kind')} label="Goal type">
          {(aria) => (
            <select
              {...aria}
              className={SELECT_CLASS}
              value={draft.kind}
              onChange={(e) => onChange({ kind: e.target.value as TargetDraft['kind'] })}
            >
              {SLICE_1_TARGET_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          )}
        </FormField>
        {draft.kind === 'reach' && (
          <FormField id={id('comparator')} label="Reach">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={draft.comparator}
                onChange={(e) => onChange({ comparator: e.target.value as 'gte' | 'lte' })}
              >
                <option value="gte">At least</option>
                <option value="lte">At most</option>
              </select>
            )}
          </FormField>
        )}
        {draft.kind === 'change' && (
          <FormField id={id('direction')} label="Direction">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={draft.direction}
                onChange={(e) => onChange({ direction: e.target.value as 'down' | 'up' })}
              >
                <option value="down">Decrease by</option>
                <option value="up">Increase by</option>
              </select>
            )}
          </FormField>
        )}
        <FormField id={id('window')} label="Judged">
          {(aria) => (
            <select
              {...aria}
              className={SELECT_CLASS}
              value={draft.window}
              onChange={(e) => onChange({ window: e.target.value as TargetDraft['window'] })}
            >
              {GOAL_TARGET_WINDOWS.map((w) => (
                <option key={w} value={w}>
                  {WINDOW_LABEL[w]}
                </option>
              ))}
            </select>
          )}
        </FormField>
        {!readsEachEntry(draft) && (
          <FormField id={id('aggregation')} label="Using">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={draft.aggregation}
                onChange={(e) =>
                  onChange({ aggregation: e.target.value as TargetDraft['aggregation'] })
                }
              >
                {GOAL_AGGREGATIONS.map((a) => (
                  <option key={a} value={a}>
                    {AGGREGATION_LABEL[a]}
                  </option>
                ))}
              </select>
            )}
          </FormField>
        )}
        {draft.kind === 'change' && (
          <NumberField
            id={id('baseline')}
            label={withUnit('Starting value')}
            value={draft.baseline}
            error={error('baseline')}
            onChange={(baseline) => onChange({ baseline })}
          />
        )}
        <NumberField
          id={id('value')}
          label={withUnit(valueLabel)}
          value={draft.value}
          error={error('value')}
          onChange={(value) => onChange({ value })}
        />
        {draft.kind === 'range' && (
          <NumberField
            id={id('valueHi')}
            label={withUnit('High')}
            value={draft.valueHi}
            error={error('valueHi')}
            onChange={(valueHi) => onChange({ valueHi })}
          />
        )}
        {takesDueDate(draft.kind) && (
          <FormField id={id('dueOn')} label="Due (optional)">
            {(aria) => (
              <Input
                {...aria}
                type="date"
                min={today}
                value={draft.dueOn}
                onChange={(e) => onChange({ dueOn: e.target.value })}
              />
            )}
          </FormField>
        )}
      </div>
    </fieldset>
  )
}

interface NumberFieldProps {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly error: string | undefined
  readonly onChange: (value: string) => void
}

function NumberField({ id, label, value, error, onChange }: NumberFieldProps): React.JSX.Element {
  return (
    <FormField id={id} label={label} error={error}>
      {(aria) => (
        <Input
          {...aria}
          type="number"
          inputMode="decimal"
          min={0}
          step="any"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </FormField>
  )
}
