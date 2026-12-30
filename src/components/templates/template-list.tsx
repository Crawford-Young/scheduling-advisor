'use client'
import * as React from 'react'
import Link from 'next/link'
import { LayoutTemplate, Plus } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { UnsureNotice } from '@/components/forms/unsure-save'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Input,
  eventColorVariants,
} from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { noticeActionError } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { mayBeStored } from '@/lib/may-be-stored'
import { cn } from '@/lib/utils'
import { formatDuration } from '@/lib/units'
import {
  changedTemplate,
  missingGear,
  needsMarker,
  templateNameSchema,
  type EventTemplate,
  type SaveTemplateResult,
  type TemplateEditInput,
  type TemplateFailure,
} from '@/lib/event-templates'
import { TemplateFormDialog, type TemplateFields } from './template-form-dialog'
import { colorName, knownColor, storedColor } from './template-color'
import { useReturnFocus } from '@/lib/use-return-focus'

// The Templates page's list (#828, moved from Settings → My templates): the
// person's own event templates, with New template, and per row Edit (the form
// dialog), Rename and Delete. Each saves on its own. The actions arrive as props
// from the page, so this client module never imports a server one. Templates
// are OWNER-ONLY (docs/agents/event-templates.md).

const EMPTY_KEY = 'empty'
const RENAME_FAILURE = 'Could not save. Try again.'
const DELETE_FAILURE = 'Could not delete. Try again.'
const DELETE_UNSURE = "We couldn't tell if this was deleted. Reload to see."
// Rename codes whose own message is meant for the person.
const SHOWN_CODES: ReadonlySet<string> = new Set(['invalid', 'not_found'])

interface Renamed {
  readonly data: { readonly name: string }
}
interface Deleted {
  readonly data: unknown
}
type RenameResult = Renamed | TemplateFailure
type DeleteResult = Deleted | TemplateFailure

interface TemplateListProps {
  /** The session user's own templates (`getMyTemplates`), oldest first. */
  readonly templates: readonly EventTemplate[]
  /** Names of the gear the person lists; empty when they list none or it could not be read. */
  readonly ownedGear: readonly string[]
  readonly createTemplate: (input: TemplateFields) => Promise<SaveTemplateResult>
  readonly editTemplate: (input: TemplateEditInput) => Promise<SaveTemplateResult>
  readonly renameTemplate: (input: {
    readonly id: string
    readonly name: string
  }) => Promise<RenameResult>
  readonly deleteTemplate: (input: { readonly id: string }) => Promise<DeleteResult>
}

interface Alert {
  readonly text: string
  readonly id: number
  /** True when the change may or may not be stored, so a reload is offered. */
  readonly unsure: boolean
}

/** The form dialog's state; `key` changes per open so each one starts fresh. */
interface DialogState {
  readonly open: boolean
  readonly template: EventTemplate | null
  readonly key: number
}

export function TemplateList({
  templates,
  ownedGear,
  createTemplate,
  editTemplate,
  renameTemplate,
  deleteTemplate,
}: TemplateListProps): React.JSX.Element {
  const [list, setList] = React.useState(templates)
  const [read, setRead] = React.useState(templates)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [dialog, setDialog] = React.useState<DialogState>({ open: false, template: null, key: 0 })
  const [status, setStatus] = React.useState('')
  const [alert, setAlert] = React.useState<Alert | null>(null)
  const attempt = React.useRef(0)
  const rootRef = React.useRef<HTMLDivElement>(null)
  // Focus to land once the list has re-rendered: a template id's Rename button, or the empty
  // panel's wrapper. Every change that sets it also changes state, so the effect after that
  // render runs it.
  const focusTarget = React.useRef<string | null>(null)

  // A newer read of the page lists what was saved elsewhere (a copy from Browse templates that
  // landed after this page opened). Only additions are taken: this list already shows its own
  // changes, which a read begun earlier may not have.
  if (read !== templates) {
    setRead(templates)
    setList((current) => [
      ...current,
      ...templates.filter(({ id }) => ![...read, ...current].some((known) => known.id === id)),
    ])
  }

  React.useEffect(() => {
    if (focusTarget.current === null) return
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-focus-key="${focusTarget.current}"]`)
      ?.focus()
    focusTarget.current = null
  })

  function raise(text: string, unsure = false): void {
    attempt.current += 1
    setAlert({ text, id: attempt.current, unsure })
  }

  function startAction(): void {
    setStatus('')
    setAlert(null)
  }

  function finishEdit(id: string): void {
    setEditingId(null)
    focusTarget.current = id
  }

  function renamed(id: string, name: string): void {
    setList((current) => current.map((t) => (t.id === id ? { ...t, name } : t)))
    setStatus(`Renamed to ${name}`)
    finishEdit(id)
  }

  // The form has no Radix trigger and no close-focus prop, so focus goes back once it closes.
  const { remember, restore } = useReturnFocus()
  React.useEffect(() => {
    if (!dialog.open) restore()
  }, [dialog.open, restore])

  function openDialog(template: EventTemplate | null): void {
    remember()
    startAction()
    setEditingId(null)
    setDialog((current) => ({ open: true, template, key: current.key + 1 }))
  }

  function saveFields(fields: TemplateFields): Promise<SaveTemplateResult> {
    const editing = dialog.template
    if (editing === null) return createTemplate(fields)
    // The colour as the form opened on it, so an unknown one is left as stored.
    const opened = { ...editing, color: storedColor(knownColor(editing.color)) }
    return editTemplate({ id: editing.id, ...changedTemplate(fields, opened) })
  }

  /**
   * A save of the dialog opened as `session` (its key). The template is listed
   * even when the save lands late, but only its own dialog closes: one closed
   * while the save was pending may since have given way to a new one.
   */
  function saved(template: EventTemplate, session: number): void {
    if (dialog.template === null) {
      // The page's own read may have listed it already.
      setList((current) => [...current.filter((t) => t.id !== template.id), template])
      setStatus(`Created ${template.name}`)
    } else {
      setList((current) => current.map((t) => (t.id === template.id ? template : t)))
      setStatus(`Saved ${template.name}`)
    }
    setDialog((current) => (current.key === session ? { ...current, open: false } : current))
  }

  async function remove(template: EventTemplate): Promise<void> {
    startAction()
    try {
      const result = await deleteTemplate({ id: template.id })
      if ('error' in result) {
        if (result.code === 'failed') raise(DELETE_UNSURE, true)
        else raise(DELETE_FAILURE)
        return
      }
    } catch (error) {
      if (mayBeStored(error)) raise(DELETE_UNSURE, true)
      else noticeActionError(error)
      return
    }
    const index = list.findIndex((t) => t.id === template.id)
    const next = list[index + 1] ?? list[index - 1]
    setList((current) => current.filter((t) => t.id !== template.id))
    setStatus(`Deleted ${template.name}`)
    focusTarget.current = next?.id ?? EMPTY_KEY
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-end gap-2">
        <Button asChild variant="outline" className="h-11">
          <Link href="/templates/browse">Browse templates</Link>
        </Button>
        <Button type="button" className="h-11" onClick={() => openDialog(null)}>
          <Plus aria-hidden="true" />
          New template
        </Button>
      </div>
      <div ref={rootRef}>
        {list.length === 0 ? (
          <div data-focus-key={EMPTY_KEY} tabIndex={-1} className="outline-none">
            <EmptyPanel
              icon={LayoutTemplate}
              title="No templates yet."
              description="Choose New template or Browse templates, or Save as template on an event."
              className="py-6"
            />
          </div>
        ) : (
          <ul className="divide-border divide-y">
            {list.map((template) => (
              <li key={template.id}>
                {editingId === template.id ? (
                  <RenameRow
                    template={template}
                    renameTemplate={renameTemplate}
                    onStart={startAction}
                    onRenamed={(name) => renamed(template.id, name)}
                    onRefused={raise}
                    onCancel={() => finishEdit(template.id)}
                  />
                ) : (
                  <TemplateRow
                    template={template}
                    missing={missingGear(template.needs, ownedGear)}
                    onEdit={() => openDialog(template)}
                    onRename={() => {
                      startAction()
                      setEditingId(template.id)
                    }}
                    onDelete={() => void remove(template)}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p role="status" className="sr-only">
        {status}
      </p>
      {alert?.unsure ? (
        <UnsureNotice key={alert.id} text={alert.text} />
      ) : (
        <p role="alert" className="text-destructive-text text-sm empty:hidden">
          {alert !== null && <span key={alert.id}>{alert.text}</span>}
        </p>
      )}
      <TemplateFormDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        template={dialog.template}
        onSave={saveFields}
        onSaved={(template) => saved(template, dialog.key)}
        ownedGear={ownedGear}
      />
    </div>
  )
}

interface TemplateRowProps {
  readonly template: EventTemplate
  /** Gear it needs that the person doesn't list. */
  readonly missing: readonly string[]
  readonly onEdit: () => void
  readonly onRename: () => void
  readonly onDelete: () => void
}

function TemplateRow({
  template,
  missing,
  onEdit,
  onRename,
  onDelete,
}: TemplateRowProps): React.JSX.Element {
  const color = knownColor(template.color)
  // An all-day template (#368) fills the whole day, so it says so, not "24 h".
  const length = template.allDay ? 'All day' : formatDuration(template.durationMinutes)
  return (
    <Row
      leading={
        <span
          aria-hidden="true"
          data-template-swatch=""
          className={cn(eventColorVariants({ color }), 'size-3 shrink-0 rounded-full p-0')}
        />
      }
      label={<span className="wrap-anywhere">{template.name}</span>}
      description={
        <>
          <span className="wrap-anywhere">{`${template.title} · ${length} · ${colorName(color)}`}</span>
          {missing.length > 0 && (
            <span className="text-foreground block wrap-anywhere">{needsMarker(missing)}</span>
          )}
        </>
      }
      stackTrailing
      trailing={
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11"
            aria-label={`Edit ${template.name}`}
            onClick={onEdit}
          >
            Edit
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-11"
            data-focus-key={template.id}
            aria-label={`Rename ${template.name}`}
            onClick={onRename}
          >
            Rename
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                variant="outline"
                className="h-11"
                aria-label={`Delete ${template.name}`}
              >
                Delete
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
              <AlertDialogHeader>
                <AlertDialogTitle className="wrap-anywhere">{`Delete "${template.name}"?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Events made from it stay as they are.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={onDelete}>Delete</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      }
    />
  )
}

interface RenameRowProps {
  readonly template: EventTemplate
  readonly renameTemplate: TemplateListProps['renameTemplate']
  readonly onStart: () => void
  readonly onRenamed: (name: string) => void
  readonly onRefused: (text: string) => void
  readonly onCancel: () => void
}

function RenameRow({
  template,
  renameTemplate,
  onStart,
  onRenamed,
  onRefused,
  onCancel,
}: RenameRowProps): React.JSX.Element {
  const baseId = React.useId()
  const fieldId = `${baseId}-name`
  const errorId = `${baseId}-error`
  const [name, setName] = React.useState(template.name)
  const [fieldError, setFieldError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const pendingRef = React.useRef(false)
  const fieldRef = React.useRef<HTMLInputElement>(null)

  async function save(): Promise<void> {
    if (pendingRef.current) return
    onStart()
    const parsed = templateNameSchema.safeParse(name)
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]!.message)
      fieldRef.current?.focus()
      return
    }
    setFieldError(null)
    pendingRef.current = true
    setPending(true)
    try {
      const result = await renameTemplate({ id: template.id, name: parsed.data })
      if ('data' in result) {
        onRenamed(result.data.name)
        return
      }
      onRefused(SHOWN_CODES.has(result.code) ? result.error : RENAME_FAILURE)
    } catch (error) {
      if (!noticeActionError(error)) onRefused(RENAME_FAILURE)
    }
    pendingRef.current = false
    setPending(false)
  }

  return (
    <Row label="Template name" htmlFor={fieldId}>
      <div className="flex flex-wrap gap-2">
        <Input
          ref={fieldRef}
          id={fieldId}
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              onCancel()
            } else if (e.key === 'Enter') {
              // Enter renames only, never submits an enclosing form.
              e.preventDefault()
              void save()
            }
          }}
          aria-invalid={fieldError !== null}
          aria-describedby={fieldError !== null ? errorId : undefined}
          className="h-11 min-w-0 flex-1 basis-48"
        />
        <Button type="button" className="h-11" aria-disabled={pending} onClick={() => void save()}>
          {pending ? 'Saving…' : 'Save name'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="h-11"
          aria-label="Cancel rename"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
      {fieldError !== null && (
        <p id={errorId} className="text-destructive-text mt-1 text-sm">
          {fieldError}
        </p>
      )}
    </Row>
  )
}
