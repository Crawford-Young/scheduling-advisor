'use client'

import * as React from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { Button, Input, Label } from '@/lib/ui'
import {
  MAX_TEMPLATE_NAME_LENGTH,
  templateNameSchema,
  type SaveTemplateResult,
} from '@/lib/event-templates'

// "Save as template" (cybond-specs#31 slice 1) inside the event dialog. It
// saves the event AS STORED (the caller's action re-reads it by id), not the
// dialog's unsaved edits, and never submits the event form: Enter in the name
// field is caught here. The save is a prop, so no server action is imported.

const GENERIC_FAILURE = 'Could not save. Try again.'
// Codes whose own message is meant for the person.
const SHOWN_CODES: ReadonlySet<string> = new Set(['invalid', 'cap', 'not_found'])

interface SaveAsTemplateProps {
  /** Saves the stored event under this name (the caller binds the event id). */
  readonly onSave: (name: string) => Promise<SaveTemplateResult>
  /** The event's title; the field starts with it, cut to the name cap. */
  readonly defaultName: string
}

interface Alert {
  readonly text: string
  readonly id: number
}

export function SaveAsTemplate({ onSave, defaultName }: SaveAsTemplateProps): React.JSX.Element {
  const baseId = React.useId()
  const nameId = `${baseId}-name`
  const fieldErrorId = `${baseId}-field-error`
  const hintId = `${baseId}-hint`
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState(() =>
    Array.from(defaultName).slice(0, MAX_TEMPLATE_NAME_LENGTH).join(''),
  )
  const [fieldError, setFieldError] = React.useState<string | null>(null)
  const [alert, setAlert] = React.useState<Alert | null>(null)
  const [saved, setSaved] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const openerRef = React.useRef<HTMLButtonElement>(null)
  const nameRef = React.useRef<HTMLInputElement>(null)
  const attempt = React.useRef(0)

  React.useEffect(() => {
    if (open) nameRef.current?.focus()
  }, [open])

  function close(): void {
    setOpen(false)
    setFieldError(null)
    setAlert(null)
    // The opener mounts again once the field row is gone.
    requestAnimationFrame(() => openerRef.current?.focus())
  }

  async function save(): Promise<void> {
    if (pending) return
    setAlert(null)
    setSaved(null)
    const parsed = templateNameSchema.safeParse(name)
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]!.message)
      nameRef.current?.focus()
      return
    }
    setFieldError(null)
    setPending(true)
    attempt.current += 1
    const id = attempt.current
    try {
      const result = await onSave(parsed.data)
      if ('data' in result) {
        setSaved(`Saved "${result.data.name}" to My templates`)
        close()
      } else {
        setAlert({ text: SHOWN_CODES.has(result.code) ? result.error : GENERIC_FAILURE, id })
      }
    } catch (error) {
      if (!noticeActionError(error)) setAlert({ text: GENERIC_FAILURE, id })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="space-y-2">
      {open ? (
        <div className="space-y-2">
          <Label htmlFor={nameId}>Template name</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              ref={nameRef}
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                // The field sits inside the event form: Enter saves the template only.
                e.preventDefault()
                void save()
              }}
              aria-invalid={fieldError !== null}
              aria-describedby={fieldError !== null ? fieldErrorId : hintId}
              className="h-11 min-w-0 flex-1 basis-48"
            />
            <Button
              type="button"
              className="h-11"
              aria-disabled={pending}
              onClick={() => void save()}
            >
              {pending ? 'Saving…' : 'Save template'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="h-11"
              aria-label="Cancel template"
              onClick={close}
            >
              Cancel
            </Button>
          </div>
          {fieldError !== null ? (
            <p id={fieldErrorId} className="text-destructive-text text-sm">
              {fieldError}
            </p>
          ) : (
            <p id={hintId} className="text-muted-foreground text-sm">
              Keeps the saved title, length, color, notes, checklists and links. Exercises, location
              and description aren&apos;t kept.
            </p>
          )}
        </div>
      ) : (
        <Button
          ref={openerRef}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setSaved(null)
            setOpen(true)
          }}
        >
          Save as template
        </Button>
      )}
      <p
        role="status"
        data-testid="save-template-status"
        className="text-muted-foreground text-sm empty:hidden"
      >
        {saved}
      </p>
      <p
        role="alert"
        data-testid="save-template-alert"
        className="text-destructive-text text-sm empty:hidden"
      >
        {alert !== null && <span key={alert.id}>{alert.text}</span>}
      </p>
    </div>
  )
}
