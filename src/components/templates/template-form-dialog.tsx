'use client'
import * as React from 'react'
import {
  ColorSwatchPicker,
  FormDialog,
  Input,
  Label,
  NumberInput,
  Switch,
  type CalendarEventColor,
} from '@/lib/ui'
import { DetailsEditor, type DetailsEditorError } from '@/components/forms/details-editor'
import { noticeActionError } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { dropBlankChecklistItems, findDetailsProblem } from '@/lib/detail-blocks-draft'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  ALL_DAY_TEMPLATE_DURATION_MINUTES,
  DEFAULT_TEMPLATE_DURATION_MINUTES,
  MAX_TEMPLATE_DURATION_MINUTES,
  addTemplateNeed,
  createTemplateSchema,
  type EventTemplate,
  type SaveTemplateResult,
} from '@/lib/event-templates'
import { DEFAULT_COLOR, knownColor } from './template-color'
import { TemplateNeedsField } from './template-needs-field'

// The one dialog behind New template and each row's Edit on /templates (#828):
// name, title, all day or a length, colour, the gear it needs and detail blocks. It checks the fields with the
// action's own schema before sending, so a refusal lands on its field; the
// save itself is handed in (the page passes the action down as a prop).
// Templates are OWNER-ONLY (docs/agents/event-templates.md).

const MIN_DURATION_MINUTES = 1
const SAVE_FAILURE = 'Could not save. Try again.'
// A refusal with no field to show it at (the colour and details are checked before the
// schema, so this is a backstop).
const INVALID_TEMPLATE = "This template can't be saved as it is."
// Codes whose own message is meant for the person.
const SHOWN_CODES: ReadonlySet<string> = new Set(['invalid', 'not_found', 'cap'])

/** The fields a save sends: `createTemplate`'s input, and `updateTemplate`'s without the id. */
export interface TemplateFields {
  readonly name: string
  readonly title: string
  readonly durationMinutes: number
  readonly allDay: boolean
  readonly color: string | null
  readonly details: readonly DetailBlock[]
  readonly needs: readonly string[]
}

type FieldKey = 'name' | 'title' | 'durationMinutes' | 'needs'
type FieldErrors = Partial<Record<FieldKey, string>>

const FIELD_ORDER: readonly FieldKey[] = ['name', 'title', 'durationMinutes', 'needs']

interface TemplateFormDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** The template being edited; null for a new one. */
  readonly template: EventTemplate | null
  readonly onSave: (fields: TemplateFields) => Promise<SaveTemplateResult>
  /** Called with the stored template once a save succeeds. */
  readonly onSaved: (template: EventTemplate) => void
  /** Names of the gear the person lists, offered under Gear needed. */
  readonly ownedGear: readonly string[]
}

function isFieldKey(key: unknown): key is FieldKey {
  return FIELD_ORDER.includes(key as FieldKey)
}

export function TemplateFormDialog({
  open,
  onOpenChange,
  template,
  onSave,
  onSaved,
  ownedGear,
}: TemplateFormDialogProps): React.JSX.Element {
  const baseId = React.useId()
  const ids: Readonly<Record<FieldKey, string>> = {
    name: `${baseId}-name`,
    title: `${baseId}-title`,
    durationMinutes: `${baseId}-length`,
    needs: `${baseId}-needs`,
  }
  const colorLabelId = `${baseId}-color`
  const allDayId = `${baseId}-all-day`
  const [name, setName] = React.useState(template?.name ?? '')
  const [title, setTitle] = React.useState(template?.title ?? '')
  const [allDay, setAllDay] = React.useState(template?.allDay ?? false)
  // Empty while the person retypes it; the schema refuses an empty length at its field.
  // An all-day template's whole day is no length to offer once All day is off.
  const [durationMinutes, setDurationMinutes] = React.useState<number | undefined>(
    template === null || template.allDay
      ? DEFAULT_TEMPLATE_DURATION_MINUTES
      : template.durationMinutes,
  )
  const [color, setColor] = React.useState<CalendarEventColor>(knownColor(template?.color ?? null))
  const [details, setDetails] = React.useState<readonly DetailBlock[]>(template?.details ?? [])
  const [needs, setNeeds] = React.useState<readonly string[]>(template?.needs ?? [])
  const [needText, setNeedText] = React.useState('')
  const [fieldErrors, setFieldErrors] = React.useState<FieldErrors>({})
  const [detailsError, setDetailsError] = React.useState<DetailsEditorError | null>(null)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const pendingRef = React.useRef(false)
  const errorCount = React.useRef(0)
  // Bumped each time the dialog opens or closes: a save answered after the person
  // closed the dialog (Escape while it was pending) never writes into it.
  const session = React.useRef(0)

  React.useEffect(() => {
    session.current += 1
  }, [open])

  /** Ends a failed save; `text` is null when a notice already said what happened. */
  function refuse(text: string | null, started: number): void {
    if (text !== null && session.current === started) setFormError(text)
    pendingRef.current = false
    setPending(false)
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault()
    if (pendingRef.current) return
    setFormError(null)
    // Blank checklist items are dropped, not errors, as in the event dialog.
    const savedDetails = dropBlankChecklistItems(details)
    const problem = findDetailsProblem(savedDetails)
    if (problem !== null) {
      errorCount.current += 1
      setDetailsError({ ...problem, id: errorCount.current })
      return
    }
    setDetailsError(null)
    // A gear name typed but not added yet is part of what is being saved.
    const added = needText.trim() === '' ? { needs } : addTemplateNeed(needs, needText, ownedGear)
    const parsed = createTemplateSchema.safeParse({
      name,
      title,
      durationMinutes: allDay ? ALL_DAY_TEMPLATE_DURATION_MINUTES : durationMinutes,
      allDay,
      color: color === DEFAULT_COLOR ? null : color,
      details: savedDetails,
      needs: 'error' in added ? needs : added.needs,
    })
    if (!parsed.success || 'error' in added) {
      const errors: FieldErrors = 'error' in added ? { needs: added.error } : {}
      for (const issue of parsed.error?.issues ?? []) {
        const key = issue.path[0]
        if (isFieldKey(key)) errors[key] ??= issue.message
      }
      setFieldErrors(errors)
      const first = FIELD_ORDER.find((key) => errors[key] !== undefined)
      if (first !== undefined) document.getElementById(ids[first])?.focus()
      else setFormError(INVALID_TEMPLATE)
      return
    }
    setFieldErrors({})
    pendingRef.current = true
    setPending(true)
    const started = session.current
    try {
      const result = await onSave(parsed.data)
      if ('data' in result) {
        // Handed on even when late: the template exists, and the list decides.
        onSaved(result.data)
        return
      }
      refuse(SHOWN_CODES.has(result.code) ? result.error : SAVE_FAILURE, started)
    } catch (error) {
      refuse(noticeActionError(error) ? null : SAVE_FAILURE, started)
    }
  }

  function describedBy(key: FieldKey): string | undefined {
    return fieldErrors[key] === undefined ? undefined : `${ids[key]}-error`
  }

  function fieldError(key: FieldKey): React.ReactNode {
    const text = fieldErrors[key]
    if (text === undefined) return null
    return (
      <p id={`${ids[key]}-error`} className="text-destructive-text text-sm">
        {text}
      </p>
    )
  }

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      onSubmit={(e) => void handleSubmit(e)}
      title={template === null ? 'New template' : 'Edit template'}
      description="Pick it under Add from template in an event."
      isPending={pending}
      submitLabel="Save template"
      pendingLabel="Saving…"
      className={DIALOG_GUTTER_CLASS}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.name}>Name</Label>
          <Input
            id={ids.name}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={fieldErrors.name !== undefined}
            aria-describedby={describedBy('name')}
          />
          {fieldError('name')}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.title}>Title</Label>
          <Input
            id={ids.title}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            aria-invalid={fieldErrors.title !== undefined}
            aria-describedby={describedBy('title')}
          />
          {fieldError('title')}
        </div>
        <div className="flex items-center gap-2">
          {/* aria-labelledby: a <label for> does not name a switch <button> in the
          browser's axe button-name check. */}
          <Switch
            id={allDayId}
            checked={allDay}
            onCheckedChange={setAllDay}
            aria-labelledby={`${allDayId}-label`}
          />
          <Label id={`${allDayId}-label`} htmlFor={allDayId}>
            All day
          </Label>
        </div>
        {!allDay && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.durationMinutes}>Length in minutes</Label>
            <NumberInput
              id={ids.durationMinutes}
              allowEmpty
              value={durationMinutes}
              onChange={setDurationMinutes}
              min={MIN_DURATION_MINUTES}
              max={MAX_TEMPLATE_DURATION_MINUTES}
              aria-invalid={fieldErrors.durationMinutes !== undefined}
              aria-describedby={describedBy('durationMinutes')}
            />
            {fieldError('durationMinutes')}
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <span id={colorLabelId} className="text-sm leading-none font-medium">
            Color
          </span>
          <ColorSwatchPicker value={color} onChange={setColor} aria-labelledby={colorLabelId} />
        </div>
        <TemplateNeedsField
          inputId={ids.needs}
          needs={needs}
          onNeedsChange={setNeeds}
          text={needText}
          onTextChange={setNeedText}
          ownedGear={ownedGear}
          error={fieldErrors.needs}
          onError={(needsError) => setFieldErrors((current) => ({ ...current, needs: needsError }))}
        />
        <DetailsEditor
          blocks={details}
          onChange={(blocks) => {
            setDetails(blocks)
            setDetailsError(null)
          }}
          error={detailsError}
        />
        <p role="alert" className="text-destructive-text text-sm empty:hidden">
          {formError}
        </p>
      </div>
    </FormDialog>
  )
}
