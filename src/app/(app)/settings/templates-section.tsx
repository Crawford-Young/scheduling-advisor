'use client'
import * as React from 'react'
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
} from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { formatDuration } from '@/lib/units'
import { templateNameSchema, type EventTemplate } from '@/lib/event-templates'
import { deleteTemplate, renameTemplate } from '@/server/actions/event-templates'
import { SettingsSection } from './settings-section'

// Settings → My templates (cybond-specs#31 slice 1): the person's own event
// templates, with rename and delete. Each saves on its own, outside the sticky
// Save. The section renders inside the settings page, so Enter in the rename
// field is caught here and never submits an enclosing form. Templates are
// OWNER-ONLY (docs/agents/event-templates.md).

const RENAME_FAILURE = 'Could not save. Try again.'
const DELETE_FAILURE = 'Could not delete. Try again.'
// Rename codes whose own message is meant for the person.
const SHOWN_CODES: ReadonlySet<string> = new Set(['invalid', 'not_found'])

interface TemplatesSectionProps {
  /** The session user's own templates (`getMyTemplates`), oldest first. */
  readonly templates: readonly EventTemplate[]
}

interface Alert {
  readonly text: string
  readonly id: number
}

export function TemplatesSection({ templates }: TemplatesSectionProps): React.JSX.Element {
  const [list, setList] = React.useState(templates)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState('')
  const [alert, setAlert] = React.useState<Alert | null>(null)
  const attempt = React.useRef(0)
  const rootRef = React.useRef<HTMLDivElement>(null)
  // Focus to land once the list has re-rendered: a template id's Rename button, or the empty
  // line. Every change that sets it also changes state, so the effect after that render runs it.
  const focusTarget = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (focusTarget.current === null) return
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-focus-key="${focusTarget.current}"]`)
      ?.focus()
    focusTarget.current = null
  })

  function raise(text: string): void {
    attempt.current += 1
    setAlert({ text, id: attempt.current })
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

  async function remove(template: EventTemplate): Promise<void> {
    startAction()
    try {
      const result = await deleteTemplate({ id: template.id })
      if ('error' in result) {
        raise(DELETE_FAILURE)
        return
      }
    } catch {
      raise(DELETE_FAILURE)
      return
    }
    const index = list.findIndex((t) => t.id === template.id)
    const next = list[index + 1] ?? list[index - 1]
    setList((current) => current.filter((t) => t.id !== template.id))
    setStatus(`Deleted ${template.name}`)
    focusTarget.current = next?.id ?? EMPTY_KEY
  }

  return (
    <SettingsSection
      id="templates"
      title="My templates"
      description="Private. Pick one under Add from template in an event."
    >
      <div ref={rootRef}>
        {list.length === 0 ? (
          <p
            data-focus-key={EMPTY_KEY}
            tabIndex={-1}
            className="text-muted-foreground py-2 text-sm outline-none"
          >
            No templates yet. Open an event on the calendar and choose Save as template.
          </p>
        ) : (
          <ul className="divide-border divide-y">
            {list.map((template) => (
              <li key={template.id}>
                {editingId === template.id ? (
                  <RenameRow
                    template={template}
                    onStart={startAction}
                    onRenamed={(name) => renamed(template.id, name)}
                    onRefused={raise}
                    onCancel={() => finishEdit(template.id)}
                  />
                ) : (
                  <TemplateRow
                    template={template}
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
      <p role="alert" className="text-destructive-text text-sm empty:hidden">
        {alert !== null && <span key={alert.id}>{alert.text}</span>}
      </p>
    </SettingsSection>
  )
}

const EMPTY_KEY = 'empty'

interface TemplateRowProps {
  readonly template: EventTemplate
  readonly onRename: () => void
  readonly onDelete: () => void
}

function TemplateRow({ template, onRename, onDelete }: TemplateRowProps): React.JSX.Element {
  return (
    <Row
      label={<span className="break-words">{template.name}</span>}
      description={`${template.title} · ${formatDuration(template.durationMinutes)}`}
      trailing={
        <div className="flex gap-2">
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
                <AlertDialogTitle>{`Delete "${template.name}"?`}</AlertDialogTitle>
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
  readonly onStart: () => void
  readonly onRenamed: (name: string) => void
  readonly onRefused: (text: string) => void
  readonly onCancel: () => void
}

function RenameRow({
  template,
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
    } catch {
      onRefused(RENAME_FAILURE)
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
              // Inside the settings page: Enter renames only, never submits a form.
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
