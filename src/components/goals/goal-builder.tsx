'use client'

import * as React from 'react'
import { flushSync } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus, Trash2 } from 'lucide-react'
import { createGoal, saveGoalChanges } from '@/server/actions/goals'
import {
  NOTICED,
  noticeOrThrow,
  UNCONFIRMED_DURATION_MS,
  UNCONFIRMED_TOAST_ID,
} from '@/lib/action-error-notice'
import {
  NEW_MEASURE,
  actionErrorText,
  buildGoalInput,
  draftUnit,
  newTargetDraft,
  readsEachEntry,
  takesDueDate,
  templateMeasureOption,
  type DraftErrors,
  type ExistingMeasure,
  type GoalDraftKind,
  type GoalTargetDraft,
} from '@/lib/goals/builder'
import {
  buildGoalUpdate,
  dayAfter,
  daysMoved,
  earliestDue,
  editDateError,
  explainShiftedDue,
  goalToDrafts,
  hasCheckpointToMove,
  isTemplateDraft,
  keepsBaseline,
  mergeDrafts,
  overflowsTargets,
  shiftCheckpoints,
  stillNeeded,
  type StoredGoal,
} from '@/lib/goals/builder-form'
import { composeGoal, needsGear, type ComposedGoal } from '@/lib/goals/compose'
import { TEMPLATES_BY_KEY, type HabitSuggestion, type MeasureSpec } from '@/lib/goals/templates'
import {
  GOAL_AGGREGATIONS,
  GOAL_MEASURE_DIMENSIONS,
  GOAL_SAVE_FAILED,
  GOAL_TARGET_WINDOWS,
  MAX_GOAL_TITLE,
  MAX_TARGETS_PER_GOAL,
  SLICE_1_TARGET_KINDS,
  targetDateError,
  type GoalKind,
  type TemplateKey,
} from '@/lib/schemas/goals'
import { focusInPlace } from '@/lib/focus-in-place'
import { useAnnouncement } from '@/components/common/use-announcement'
import { UnsureSave } from '@/components/forms/unsure-save'
import { mayBeStored } from '@/lib/may-be-stored'
import type { MeasureDimension, UnitPrefs } from '@/lib/units'
import { Button, Input, toast } from '@/lib/ui'
import { FormField, SELECT_CLASS } from './form-field'
import {
  AlsoAdd,
  BuilderNotes,
  DoneEventDropped,
  DoneEventStays,
  MoveCheckpoints,
  TemplatePicker,
} from './goal-builder-extras'
import { missedText, runFollowUps, unconfirmedText } from './goal-follow-ups'

const KIND_LABEL: Readonly<Record<GoalDraftKind, string>> = {
  reach: 'Reach a value',
  change: 'Change by an amount',
  above: 'Stay at or above',
  below: 'Stay at or below',
  range: 'Stay within a range',
  checkpoint: 'Checkpoint on the way',
}
const GOAL_KIND_LABEL: Readonly<Record<GoalKind, string>> = {
  ongoing: 'Ongoing',
  milestone: 'Milestone with a date',
}
// 44 px: the form's last row is tapped on a phone (WCAG 2.5.5).
const TAP_CLASS = 'min-h-11'
const GOAL_KIND_ORDER: readonly GoalKind[] = ['ongoing', 'milestone']
const MILESTONE_TARGET_KINDS: readonly GoalDraftKind[] = [...SLICE_1_TARGET_KINDS, 'checkpoint']
const WINDOW_LABEL: Readonly<Record<GoalTargetDraft['window'], string>> = {
  entry: 'Each entry',
  day: 'Per day',
  week: 'Per week',
  month: 'Per month',
}
const AGGREGATION_LABEL: Readonly<Record<GoalTargetDraft['aggregation'], string>> = {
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
const FIRST_KEY = 't0'
const SAVE_FAILED = 'Could not save the goal. Try again.'
const UNANSWERED = { error: GOAL_SAVE_FAILED } as const
const UNSURE_BUTTON =
  'aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary'
const BASELINE_KEPT_NOTE = 'Kept from when this target was made. Editing a goal never changes it.'

interface GoalBuilderProps {
  readonly measures: readonly ExistingMeasure[]
  readonly prefs: UnitPrefs
  /** The viewer's local date: the earliest due date offered. */
  readonly today: string
  /**
   * The owner's stored goal to edit instead of making a new one: the form
   * opens filled in from it and saves through `saveGoalChanges`. Templates and the
   * "Also add" follow-ups are for a new goal only.
   */
  readonly edit?: StoredGoal
  /** The owner's gear keys, for the habits that need gear; left out means none. */
  readonly gear?: readonly string[]
}

/** A save that threw: no answer when it may be stored, else what the notice says. */
function settle(error: unknown): typeof UNANSWERED | typeof NOTICED {
  return mayBeStored(error) ? UNANSWERED : noticeOrThrow(error)
}

/** The measures the picked templates read, once each, in template order. */
function templateMeasures(keys: readonly TemplateKey[]): MeasureSpec[] {
  const specs = keys.flatMap((key) => TEMPLATES_BY_KEY[key].measures)
  return specs.filter((spec, i) => specs.findIndex((s) => s.key === spec.key) === i)
}

/**
 * Builds a goal, ongoing or a milestone with a date: a title and up to
 * MAX_TARGETS_PER_GOAL targets, typed by hand or filled in from any mix of
 * templates. A template goal can also add its event and its suggested habits
 * once it is saved (`runFollowUps`). With `edit` it changes a stored goal.
 */
export function GoalBuilder({
  measures,
  prefs: livePrefs,
  today,
  edit: editNow,
  gear = [],
}: GoalBuilderProps): React.JSX.Element {
  const router = useRouter()
  // What an edit changed is told from the goal and units the form opened with,
  // so a refresh behind it cannot pass a newer value off as this person's.
  const [edit] = React.useState(editNow)
  const [openedPrefs] = React.useState(livePrefs)
  const prefs = edit === undefined ? livePrefs : openedPrefs
  const nextKey = React.useRef(1)
  const [saved, setSaved] = React.useState(false)
  const [templateKeys, setTemplateKeys] = React.useState<readonly TemplateKey[]>([])
  const [title, setTitle] = React.useState(edit?.title ?? '')
  const [kind, setKind] = React.useState<GoalKind>(edit?.kind ?? 'ongoing')
  const [targetDate, setTargetDate] = React.useState(edit?.targetDate ?? '')
  const [drafts, setDrafts] = React.useState<readonly GoalTargetDraft[]>(() =>
    edit === undefined ? [newTargetDraft(FIRST_KEY)] : goalToDrafts(edit, measures, prefs),
  )
  const [moveCheckpoints, setMoveCheckpoints] = React.useState(false)
  const [removed, setRemoved] = React.useState<ReadonlySet<string>>(new Set())
  const [addEvent, setAddEvent] = React.useState(true)
  // The boxes the person has set, by habit title; the rest keep their default.
  const [habitChoices, setHabitChoices] = React.useState<ReadonlyMap<string, boolean>>(new Map())
  const [errors, setErrors] = React.useState<DraftErrors>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  // A save with no clear answer may be stored: nothing more is sent until a reload.
  const [unsure, setUnsure] = React.useState(false)
  const [pending, startTransition] = React.useTransition()

  const compose = (keys: readonly TemplateKey[], date: string): ComposedGoal =>
    composeGoal(keys, { today, prefs, gear, ...(date === '' ? {} : { targetDate: date }) })
  const composed = compose(templateKeys, targetDate)
  const fromTemplate = composed.kind === 'milestone'
  // "After today" is a creation rule: an edit only judges a date that changed.
  const dateRule = (date: string): string | null =>
    edit === undefined ? targetDateError(date, today) : editDateError(edit, date, today)
  const dateError =
    kind === 'milestone' && targetDate !== '' ? (dateRule(targetDate) ?? undefined) : undefined
  // The days an edited milestone's date moved, while a saved checkpoint this edit
  // left on its saved date could move with it.
  const movedDays =
    edit !== undefined && kind === 'milestone' && hasCheckpointToMove(edit, drafts)
      ? daysMoved(edit.targetDate, targetDate)
      : 0
  // A ticked move the person can no longer see is forgotten, so the choice never
  // comes back ticked when the date moves again.
  if (movedDays === 0 && moveCheckpoints) setMoveCheckpoints(false)
  // A moved milestone date leaves its linked done event where it is: say so.
  const doneEventStays =
    edit?.doneEventTitle != null &&
    kind === 'milestone' &&
    targetDate !== '' &&
    targetDate !== edit.targetDate
      ? edit.doneEventTitle
      : null
  // Made ongoing, the goal drops its done event on save (an ongoing goal has none): say so.
  const doneEventDropped =
    edit?.doneEventTitle != null && kind === 'ongoing' ? edit.doneEventTitle : null

  const newId = (): string => crypto.randomUUID()
  function freshKey(): string {
    const key = `t${nextKey.current}`
    nextKey.current += 1
    return key
  }

  function update(key: string, patch: Partial<GoalTargetDraft>): void {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)))
  }

  function addTarget(): void {
    const key = freshKey()
    setDrafts((prev) => [...prev, newTargetDraft(key)])
  }

  const { announcement, announce } = useAnnouncement()

  function removeTarget(key: string): void {
    const index = drafts.findIndex((d) => d.key === key)
    // Applied at once, so focus can move off the button that leaves with the target.
    flushSync(() => setDrafts((prev) => prev.filter((d) => d.key !== key)))
    announce('Target removed.')
    if (isTemplateDraft(key)) setRemoved((prev) => new Set(prev).add(key))
    const left = document.querySelectorAll('[data-remove-target]')
    const next = left[Math.min(index, left.length - 1)]
    focusInPlace(next ?? document.querySelector('[data-add-target]'))
  }

  function changeKind(next: GoalKind): void {
    setKind(next)
    if (next === 'milestone') return
    // Only a milestone has checkpoints: on an ongoing goal each becomes a dated reach.
    setTargetDate('')
    setDrafts((prev) => prev.map((d) => (d.kind === 'checkpoint' ? { ...d, kind: 'reach' } : d)))
  }

  function toggleTemplate(key: TemplateKey): void {
    const keys = templateKeys.includes(key)
      ? templateKeys.filter((k) => k !== key)
      : [...templateKeys, key]
    const next = compose(keys, targetDate)
    const kept = new Set([...removed].filter((k) => next.drafts.some((d) => d.key === k)))
    setTemplateKeys(keys)
    setRemoved(kept)
    if (title === '' || title === composed.title) setTitle(next.title)
    if (next.kind === 'milestone') setKind('milestone')
    else if (fromTemplate) changeKind('ongoing')
    setDrafts((prev) =>
      mergeDrafts(prev, next, { removed: kept, redate: false, blankKey: freshKey() }),
    )
  }

  function startBlank(): void {
    setTemplateKeys([])
    setRemoved(new Set())
    setHabitChoices(new Map())
    setAddEvent(true)
    setTitle('')
    setKind('ongoing')
    setTargetDate('')
    setDrafts([newTargetDraft(freshKey())])
    setErrors({})
    setFormError(null)
  }

  function changeTargetDate(date: string): void {
    setTargetDate(date)
    // A new date answers the last save's complaint about the old one.
    setErrors((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([field]) => field !== 'targetDate')),
    )
    const next = compose(templateKeys, date)
    setDrafts((prev) => mergeDrafts(prev, next, { removed, redate: true, blankKey: freshKey() }))
  }

  function toggleHabit(habit: string, add: boolean): void {
    setHabitChoices((prev) => new Map(prev).set(habit, add))
  }

  // A habit that needs gear is an offer: it starts unticked.
  const addsHabit = (habit: HabitSuggestion): boolean =>
    habitChoices.get(habit.title) ?? !needsGear(habit)

  const formRef = React.useRef<HTMLFormElement>(null)

  /** Shows what stops a save, or clears the last save's errors; true when something does. */
  function refused(found: DraftErrors | null): boolean {
    if (found === null && dateError === undefined) {
      setErrors({})
      setFormError(null)
      return false
    }
    // Cleared first: the same words refused twice are then read out twice.
    flushSync(() => setFormError(null))
    flushSync(() => {
      setErrors({ ...found, ...(dateError === undefined ? {} : { targetDate: dateError }) })
      setFormError('Check the highlighted fields.')
    })
    formRef.current!.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return true
  }

  /** Says a save failed, or that it may be stored, after which nothing more is sent. */
  function fail(error: unknown, maybeStored: boolean): void {
    setFormError(maybeStored ? null : actionErrorText(error, SAVE_FAILED))
    setUnsure(maybeStored)
  }

  function saveEdit(goal: StoredGoal): void {
    const sent = moveCheckpoints ? shiftCheckpoints(goal, drafts, movedDays) : drafts
    const built = buildGoalUpdate(goal, title, sent, measures, prefs, newId, {
      kind,
      targetDate,
      today,
    })
    const found = 'errors' in built ? explainShiftedDue(built.errors, drafts, sent) : null
    if (refused(found) || 'errors' in built) return
    startTransition(async () => {
      const result = await saveGoalChanges(built.input).catch(settle)
      if (result === NOTICED) return
      if ('error' in result) {
        // A failed write of an edit may be stored too, with only the database's answer lost.
        fail(result.error, result === UNANSWERED || result.error === GOAL_SAVE_FAILED)
        return
      }
      // The page is leaving, and what it was compared with is now old: no save after this one.
      setSaved(true)
      // A raw push drops under view transitions (TESTING-TRAPS).
      React.startTransition(() => router.push(`/goals/${goal.id}`))
    })
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (unsure) return
    if (edit !== undefined) {
      saveEdit(edit)
      return
    }
    const built = buildGoalInput(title, drafts, measures, prefs, newId, {
      kind,
      targetDate,
      templateKeys,
      startedOn: today,
    })
    if (refused('errors' in built ? built.errors : null) || 'errors' in built) return
    const sent = built.input.measures
    const doneEvent =
      composed.doneEventTitle !== null && addEvent
        ? { title: composed.doneEventTitle, date: targetDate }
        : null
    const picked = composed.habits.filter(addsHabit)
    startTransition(async () => {
      const result = await createGoal(built.input).catch(settle)
      if (result === NOTICED) return
      if ('error' in result) {
        fail(result.error, result === UNANSWERED)
        return
      }
      // The goal exists from here on: whatever else fails, the person lands on
      // it and is told, so nothing can be saved twice.
      const { id: goalId, measureIds } = result.data
      // A habit asks for its template measure under the id the server stored it
      // as (a reused one of the person's, or the new one); none when the goal
      // no longer reads that measure.
      const habits = picked.map((habit) => {
        const sentId = sent?.find((m) => m.key === habit.promptMeasure)?.id
        return { habit, promptMeasureId: sentId === undefined ? undefined : measureIds[sentId] }
      })
      const { missed, unconfirmed } = await runFollowUps({ goalId, doneEvent, habits })
      if (missed.length > 0) toast.error(missedText(missed))
      // Takes the shared notice's place, with the names.
      if (unconfirmed.length > 0) {
        toast.error(unconfirmedText(unconfirmed), {
          id: UNCONFIRMED_TOAST_ID,
          duration: UNCONFIRMED_DURATION_MS,
        })
      }
      React.startTransition(() => router.push(`/goals/${goalId}`))
    })
  }

  const shownDateError = dateError ?? errors.targetDate
  return (
    <form ref={formRef} noValidate onSubmit={handleSubmit} className="space-y-6">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {edit === undefined && (
        <TemplatePicker
          selected={templateKeys}
          isFull={(key) => overflowsTargets(key, drafts.length)}
          onToggle={toggleTemplate}
          onBlank={startBlank}
        />
      )}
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
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="goal-kind" label="Goal kind">
          {(aria) => (
            <select
              {...aria}
              className={SELECT_CLASS}
              value={kind}
              onChange={(e) => changeKind(e.target.value as GoalKind)}
            >
              {GOAL_KIND_ORDER.map((k) => (
                <option key={k} value={k} disabled={k === 'ongoing' && fromTemplate}>
                  {GOAL_KIND_LABEL[k]}
                </option>
              ))}
            </select>
          )}
        </FormField>
        {kind === 'milestone' && (
          <FormField id="goal-target-date" label="Target date" error={shownDateError}>
            {(aria) => (
              <Input
                {...aria}
                type="date"
                min={dayAfter(today)}
                value={targetDate}
                onChange={(e) => changeTargetDate(e.target.value)}
              />
            )}
          </FormField>
        )}
      </div>
      {movedDays !== 0 && (
        <MoveCheckpoints days={movedDays} checked={moveCheckpoints} onChange={setMoveCheckpoints} />
      )}
      {doneEventStays !== null && <DoneEventStays title={doneEventStays} />}
      {doneEventDropped !== null && <DoneEventDropped title={doneEventDropped} />}
      <BuilderNotes needed={stillNeeded(composed, targetDate, drafts)} dropped={composed.dropped} />
      {drafts.map((draft, index) => (
        <TargetFields
          key={draft.key}
          index={index}
          draft={draft}
          measures={measures}
          templateMeasures={templateMeasures(templateKeys)}
          milestone={kind === 'milestone'}
          prefs={prefs}
          dueMin={edit === undefined ? today : earliestDue(edit, draft, today)}
          errors={errors}
          baselineKept={edit !== undefined && keepsBaseline(edit, draft)}
          onChange={(patch) => update(draft.key, patch)}
          onRemove={drafts.length > 1 ? () => removeTarget(draft.key) : undefined}
        />
      ))}
      <AlsoAdd
        eventTitle={composed.doneEventTitle}
        addEvent={addEvent}
        onAddEvent={setAddEvent}
        habits={composed.habits}
        isTicked={addsHabit}
        onHabit={toggleHabit}
      />
      <div className="flex flex-wrap items-center gap-3">
        {drafts.length < MAX_TARGETS_PER_GOAL && (
          <Button
            type="button"
            variant="outline"
            className={TAP_CLASS}
            onClick={addTarget}
            data-add-target=""
          >
            <Plus aria-hidden="true" />
            Add target
          </Button>
        )}
        <Button
          type="submit"
          className={`${TAP_CLASS} ${UNSURE_BUTTON}`}
          disabled={pending || saved}
          aria-disabled={unsure}
        >
          {pending ? 'Saving…' : edit === undefined ? 'Create goal' : 'Save changes'}
        </Button>
        {edit !== undefined && (
          <Button asChild variant="ghost" className={TAP_CLASS}>
            <Link href={`/goals/${edit.id}`}>Cancel</Link>
          </Button>
        )}
      </div>
      {unsure && <UnsureSave />}
      {!unsure && formError !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {formError}
        </p>
      )}
    </form>
  )
}

interface TargetFieldsProps {
  readonly index: number
  readonly draft: GoalTargetDraft
  readonly measures: readonly ExistingMeasure[]
  /** The picked templates' measures, offered beside the person's own. */
  readonly templateMeasures: readonly MeasureSpec[]
  /** A milestone goal: the only kind whose targets can be checkpoints. */
  readonly milestone: boolean
  readonly prefs: UnitPrefs
  /** The earliest due date offered: today, or the day after a start that is today or later. */
  readonly dueMin: string
  readonly errors: DraftErrors
  /** An edited target's stored starting value: shown, never re-captured. */
  readonly baselineKept: boolean
  readonly onChange: (patch: Partial<GoalTargetDraft>) => void
  readonly onRemove: (() => void) | undefined
}

function TargetFields({
  index,
  draft,
  measures,
  templateMeasures,
  milestone,
  prefs,
  dueMin,
  errors,
  baselineKept,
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
          <Button type="button" variant="ghost" size="sm" onClick={onRemove} data-remove-target="">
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
              {templateMeasures.map((m) => (
                <option key={m.key} value={templateMeasureOption(m.key)}>
                  {`${m.name} (template)`}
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
              onChange={(e) => onChange({ kind: e.target.value as GoalDraftKind })}
            >
              {(milestone ? MILESTONE_TARGET_KINDS : SLICE_1_TARGET_KINDS).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          )}
        </FormField>
        {(draft.kind === 'reach' || draft.kind === 'checkpoint') && (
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
              onChange={(e) => onChange({ window: e.target.value as GoalTargetDraft['window'] })}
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
                  onChange({ aggregation: e.target.value as GoalTargetDraft['aggregation'] })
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
            note={baselineKept ? BASELINE_KEPT_NOTE : undefined}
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
          <FormField
            id={id('dueOn')}
            label={draft.kind === 'checkpoint' ? 'Due' : 'Due (optional)'}
            error={error('dueOn')}
          >
            {(aria) => (
              <Input
                {...aria}
                type="date"
                min={dueMin}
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
  /** Why the number cannot be changed: the field is then read-only, with this beside it. */
  readonly note?: string | undefined
  readonly onChange: (value: string) => void
}

function NumberField({
  id,
  label,
  value,
  error,
  note,
  onChange,
}: NumberFieldProps): React.JSX.Element {
  const noteId = `${id}-note`
  return (
    <FormField id={id} label={label} error={error}>
      {(aria) => (
        <>
          <Input
            {...aria}
            {...(note === undefined ? {} : { readOnly: true, 'aria-describedby': noteId })}
            inputMode="decimal"
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
          {note !== undefined && (
            <p id={noteId} className="text-muted-foreground text-sm">
              {note}
            </p>
          )}
        </>
      )}
    </FormField>
  )
}
