'use client'
import * as React from 'react'
import { X } from 'lucide-react'
import { Button, FormDialog, Input, Label } from '@/lib/ui'
import { UnsureSave } from '@/components/forms/unsure-save'
import { mayBeStored } from '@/lib/may-be-stored'
import { noticeActionError } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  addRuleTitle,
  siteDomainSchema,
  type SaveSiteRuleResult,
  type SiteRule,
  type SiteRuleErrorCode,
  type SiteRuleFields,
} from '@/lib/site-blocking'

// The one dialog behind Add site and each row's Edit in Settings → Site
// blocking (#841): the site as typed or pasted, and the event titles it is
// open during. It checks both with the action's own rules before sending, so a
// refusal lands on its field; the save itself is handed in.

const SAVE_FAILURE = 'Could not save. Try again.'
/** Save while a save may or may not be stored: reachable and named, but it sends nothing. */
const UNSURE_SAVE_CLASS =
  'aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary'
/** Refusals with no field of their own whose message is meant for the person. */
const SHOWN_CODES: ReadonlySet<SiteRuleErrorCode> = new Set([
  'invalid',
  'not_found',
  'cap',
  'unsaved',
])

interface SiteRuleDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** The rule being edited; null for a new one. */
  readonly rule: SiteRule | null
  /** Titles of the person's own series, offered while typing. */
  readonly seriesTitles: readonly string[]
  readonly onSave: (fields: SiteRuleFields) => Promise<SaveSiteRuleResult>
  /** What is typed here may or may not be stored: Save sends nothing until a reload. */
  readonly unsure: boolean
  /** Called when a save got no clear answer. */
  readonly onUnsure: () => void
  /** Called with the stored rule once a save succeeds. */
  readonly onSaved: (rule: SiteRule) => void
}

export function SiteRuleDialog({
  open,
  onOpenChange,
  rule,
  seriesTitles,
  onSave,
  unsure,
  onUnsure,
  onSaved,
}: SiteRuleDialogProps): React.JSX.Element {
  const baseId = React.useId()
  const siteId = `${baseId}-site`
  const siteErrorId = `${siteId}-error`
  const siteRef = React.useRef<HTMLInputElement>(null)
  const titleRef = React.useRef<HTMLInputElement>(null)
  const [site, setSite] = React.useState(rule?.domain ?? '')
  const [titles, setTitles] = React.useState<readonly string[]>(rule?.titles ?? [])
  const [titleText, setTitleText] = React.useState('')
  const [siteError, setSiteError] = React.useState<string | null>(null)
  const [titleError, setTitleError] = React.useState<string | null>(null)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const pendingRef = React.useRef(false)

  function refuseSite(text: string): void {
    setSiteError(text)
    siteRef.current?.focus()
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (pendingRef.current || unsure) return
    setFormError(null)
    const parsed = siteDomainSchema.safeParse(site)
    if (!parsed.success) {
      refuseSite(parsed.error.issues[0]!.message)
      return
    }
    // A title typed but not added yet is part of what is being saved.
    const added = titleText.trim() === '' ? { titles } : addRuleTitle(titles, titleText)
    if ('error' in added) {
      setTitleError(added.error)
      titleRef.current?.focus()
      return
    }
    pendingRef.current = true
    setPending(true)
    try {
      const result = await onSave({ site, titles: added.titles })
      // Handed on even when the section closed the dialog meanwhile: the rule is saved.
      if ('data' in result) onSaved(result.data)
      else if (result.code === 'duplicate') refuseSite(result.error)
      else if (result.code === 'failed') onUnsure()
      else setFormError(SHOWN_CODES.has(result.code) ? result.error : SAVE_FAILURE)
    } catch (error) {
      noticeActionError(error)
      if (mayBeStored(error)) onUnsure()
    }
    pendingRef.current = false
    setPending(false)
  }

  return (
    <FormDialog
      open={open}
      // A save in flight holds it open, so its answer always has a place to show.
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next)
      }}
      onSubmit={(event) => void handleSubmit(event)}
      title={rule === null ? 'Add site' : 'Edit site'}
      description="The whole site is blocked, with everything under it."
      isPending={pending}
      footer={({ formId, isPending, close }) => (
        <>
          <Button type="button" variant="outline" disabled={isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={isPending}
            aria-disabled={unsure}
            className={UNSURE_SAVE_CLASS}
          >
            {isPending ? 'Saving…' : 'Save site'}
          </Button>
        </>
      )}
      // The library's footer buttons are 40px tall: 44px here, like every other target.
      className={`${DIALOG_GUTTER_CLASS} [&_button]:min-h-11`}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={siteId}>Site</Label>
          <Input
            ref={siteRef}
            id={siteId}
            value={site}
            onChange={(event) => {
              setSite(event.target.value)
              setSiteError(null)
            }}
            placeholder="example.com"
            inputMode="url"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={siteError !== null}
            aria-describedby={siteError === null ? undefined : siteErrorId}
            className="h-11"
          />
          {siteError !== null && (
            <p id={siteErrorId} className="text-destructive-text text-sm">
              {siteError}
            </p>
          )}
        </div>
        <TitlesField
          inputId={`${baseId}-title`}
          inputRef={titleRef}
          titles={titles}
          onTitlesChange={setTitles}
          text={titleText}
          onTextChange={setTitleText}
          seriesTitles={seriesTitles}
          error={titleError}
          onError={setTitleError}
        />
        {unsure ? (
          <UnsureSave />
        ) : (
          <p role="alert" className="text-destructive-text text-sm empty:hidden">
            {formError}
          </p>
        )}
      </div>
    </FormDialog>
  )
}

interface TitlesFieldProps {
  readonly inputId: string
  readonly inputRef: React.RefObject<HTMLInputElement | null>
  readonly titles: readonly string[]
  readonly onTitlesChange: (titles: readonly string[]) => void
  /** The title being typed; one left here is added when the dialog saves. */
  readonly text: string
  readonly onTextChange: (text: string) => void
  readonly seriesTitles: readonly string[]
  readonly error: string | null
  readonly onError: (error: string | null) => void
}

/** "Open during": the event titles that unblock the site, and a field to add one. */
function TitlesField({
  inputId,
  inputRef,
  titles,
  onTitlesChange,
  text,
  onTextChange,
  seriesTitles,
  error,
  onError,
}: TitlesFieldProps): React.JSX.Element {
  const labelId = `${inputId}-label`
  const hintId = `${inputId}-hint`
  const errorId = `${inputId}-error`
  const offeredId = `${inputId}-offered`
  /** The title last added, for screen readers; empty once typing starts again. */
  const [said, setSaid] = React.useState('')

  function add(): void {
    const added = addRuleTitle(titles, text)
    if ('error' in added) {
      onError(added.error)
    } else {
      const isNew = added.titles.length > titles.length
      onTitlesChange(added.titles)
      onTextChange('')
      setSaid(isNew ? `Added ${text.trim()}` : '')
    }
    inputRef.current?.focus()
  }

  // Enter adds the typed title rather than saving the dialog; with nothing typed
  // it saves, as in the other field. A held Enter past its first press does neither.
  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    if (!event.repeat && text.trim() === '') return
    event.preventDefault()
    if (!event.repeat) add()
  }

  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-2">
      <Label id={labelId} htmlFor={inputId}>
        Open during
      </Label>
      <p id={hintId} className="text-muted-foreground text-sm">
        Titles of the events that open this site. The whole title has to match; capital letters
        don&apos;t matter. With none, the site is always blocked.
      </p>
      {titles.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {titles.map((title) => (
            <li key={title} className="max-w-full">
              <Button
                type="button"
                variant="secondary"
                className="h-11 max-w-full rounded-full"
                aria-label={`Remove title ${title}`}
                onClick={() => {
                  onTitlesChange(titles.filter((other) => other !== title))
                  onError(null)
                  setSaid('')
                  inputRef.current?.focus()
                }}
              >
                <span className="truncate">{title}</span>
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          ref={inputRef}
          id={inputId}
          list={offeredId}
          value={text}
          onChange={(event) => {
            onTextChange(event.target.value)
            setSaid('')
            onError(null)
          }}
          onKeyDown={handleKeyDown}
          placeholder="Event title"
          autoComplete="off"
          aria-invalid={error !== null}
          aria-describedby={error === null ? hintId : `${errorId} ${hintId}`}
          className="h-11 min-w-0 flex-1"
        />
        <datalist id={offeredId}>
          {seriesTitles.map((title) => (
            <option key={title} value={title} />
          ))}
        </datalist>
        <Button
          type="button"
          variant="outline"
          className="h-11 shrink-0"
          aria-label="Add event title"
          onClick={add}
        >
          Add
        </Button>
      </div>
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <p role="status" className="sr-only">
        {said}
      </p>
    </div>
  )
}
