'use client'
import * as React from 'react'
import { Plus } from 'lucide-react'
import { useRouter } from 'next/navigation'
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
} from '@/lib/ui'
import { UnsureNotice } from '@/components/forms/unsure-save'
import { Row } from '@/components/ui-shims/row'
import { noticeActionError } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { mayBeStored } from '@/lib/may-be-stored'
import {
  changedSiteRule,
  type SaveSiteRuleResult,
  type SiteRule,
  type SiteRuleFields,
} from '@/lib/site-blocking'
import { addSiteRule, removeSiteRule, saveSiteRuleChanges } from '@/server/actions/site-blocking'
import { SettingsSection } from './settings-section'
import { SiteRuleDialog } from './site-rule-dialog'

// Settings → Site blocking (#841): the sites the browser extension blocks and
// the events each is open during. Every change saves on its own, outside the
// sticky Save. The list is OWNER-ONLY (docs/agents/site-blocking.md).

const EMPTY_KEY = 'empty'
const REMOVE_FAILURE = 'Could not remove. Try again.'
const UNSURE_REMOVE = "We couldn't tell if this was removed. Reload to see."
/** A site's buttons once its removal may or may not be done: reachable and named, sending nothing. */
const UNSURE_ROW_CLASS = 'h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50'

interface SiteBlockingSectionProps {
  /** The session user's own rules, by domain. */
  readonly rules: readonly SiteRule[]
  /** Titles of the session user's own series, offered in the dialog. */
  readonly seriesTitles: readonly string[]
}

/** The dialog's state; `key` changes per open so each one starts fresh. */
interface DialogState {
  readonly open: boolean
  readonly rule: SiteRule | null
  readonly key: number
}

function byDomain(a: SiteRule, b: SiteRule): number {
  return a.domain < b.domain ? -1 : 1
}

export function SiteBlockingSection({
  rules,
  seriesTitles,
}: SiteBlockingSectionProps): React.JSX.Element {
  const router = useRouter()
  const [list, setList] = React.useState(rules)
  const [read, setRead] = React.useState(rules)
  const [dialog, setDialog] = React.useState<DialogState>({ open: false, rule: null, key: 0 })
  /** Rules whose last save may or may not be stored say so until a reload; a new one, by its dialog. */
  const [unsure, setUnsure] = React.useState<readonly (string | number)[]>([])
  /** Rules whose removal may or may not be done: their rows say so until a reload. */
  const [unsureRemoves, setUnsureRemoves] = React.useState<readonly string[]>([])
  const [status, setStatus] = React.useState('')
  const [alert, setAlert] = React.useState('')
  const rootRef = React.useRef<HTMLDivElement>(null)
  // Focus to land once the list has re-rendered: a rule id's Edit button, or the empty panel.
  const focusTarget = React.useRef<string | null>(null)

  // Each save re-reads the page, so a newer read holds every change made here.
  if (read !== rules) {
    setRead(rules)
    setList(rules)
  }

  React.useEffect(() => {
    if (focusTarget.current === null) return
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-focus-key="${focusTarget.current}"]`)
      ?.focus()
    focusTarget.current = null
  })

  const edited = dialog.rule?.id ?? dialog.key

  function openDialog(rule: SiteRule | null): void {
    setStatus('')
    setAlert('')
    setDialog((current) => ({ open: true, rule, key: current.key + 1 }))
  }

  async function saveFields(fields: SiteRuleFields): Promise<SaveSiteRuleResult> {
    const editing = dialog.rule
    const result = await (editing === null
      ? addSiteRule(fields)
      : saveSiteRuleChanges({ id: editing.id, ...changedSiteRule(fields, editing) }))
    // "Already on your list" may be of a site this list lacks: an add with no clear answer.
    if ('code' in result && result.code === 'duplicate') router.refresh()
    return result
  }

  /** Lists the saved rule, and closes the dialog it came from (`session`), never a later one. */
  function saved(rule: SiteRule, session: DialogState): void {
    setList((current) => [...current.filter(({ id }) => id !== rule.id), rule].sort(byDomain))
    setStatus(`${session.rule === null ? 'Added' : 'Saved'} ${rule.domain}`)
    setDialog((current) => (current.key === session.key ? { ...current, open: false } : current))
  }

  /** Marks the row, and closes a dialog of it opened while the removal was out. */
  function markUnsureRemove(id: string): void {
    setUnsureRemoves((ids) => [...ids, id])
    setDialog((current) => (current.rule?.id === id ? { ...current, open: false } : current))
  }

  async function remove(rule: SiteRule): Promise<void> {
    // A confirmation opened while an earlier removal was out: the row says what it can.
    if (unsureRemoves.includes(rule.id)) return
    setStatus('')
    setAlert('')
    try {
      const result = await removeSiteRule({ id: rule.id })
      if ('error' in result) {
        if (result.code === 'failed') markUnsureRemove(rule.id)
        else setAlert(REMOVE_FAILURE)
        return
      }
    } catch (error) {
      noticeActionError(error)
      if (mayBeStored(error)) markUnsureRemove(rule.id)
      return
    }
    const index = list.findIndex(({ id }) => id === rule.id)
    focusTarget.current = (list[index + 1] ?? list[index - 1])?.id ?? EMPTY_KEY
    setList((current) => current.filter(({ id }) => id !== rule.id))
    setStatus(`Removed ${rule.domain}`)
  }

  return (
    <SettingsSection
      id="site-blocking"
      title="Site blocking"
      description="Sites the Cybond browser extension blocks, except during the events you choose."
    >
      <div ref={rootRef}>
        {list.length > 0 && (
          <ul className="divide-border divide-y">
            {list.map((rule) => (
              <li key={rule.id}>
                <SiteRow
                  rule={rule}
                  unsure={unsureRemoves.includes(rule.id)}
                  onEdit={() => openDialog(rule)}
                  onRemove={() => void remove(rule)}
                />
                {unsureRemoves.includes(rule.id) && (
                  <div className="pb-4">
                    <UnsureNotice text={UNSURE_REMOVE} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-2 flex items-center justify-between gap-2">
          {list.length === 0 && (
            <p
              data-focus-key={EMPTY_KEY}
              tabIndex={-1}
              className="text-muted-foreground text-sm outline-none"
            >
              No sites are blocked.
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            className="ml-auto h-11"
            onClick={() => openDialog(null)}
          >
            <Plus aria-hidden="true" />
            Add site
          </Button>
        </div>
      </div>
      <p role="status" className="sr-only">
        {status}
      </p>
      {alert !== '' && (
        <p role="alert" className="text-destructive-text text-sm">
          {alert}
        </p>
      )}
      <SiteRuleDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
        rule={dialog.rule}
        seriesTitles={seriesTitles}
        onSave={saveFields}
        unsure={unsure.includes(edited)}
        onUnsure={() => setUnsure((ids) => [...ids, edited])}
        onSaved={(rule) => saved(rule, dialog)}
      />
    </SettingsSection>
  )
}

interface SiteRowProps {
  readonly rule: SiteRule
  /** Its removal may or may not be done: neither button sends anything until a reload. */
  readonly unsure: boolean
  readonly onEdit: () => void
  readonly onRemove: () => void
}

function SiteRow({ rule, unsure, onEdit, onRemove }: SiteRowProps): React.JSX.Element {
  const { id, domain, titles } = rule
  return (
    <Row
      label={<span className="wrap-anywhere">{domain}</span>}
      description={
        <span className="wrap-anywhere">
          {titles.length === 0 ? 'Always blocked' : `Open during ${titles.join(', ')}`}
        </span>
      }
      stackTrailing
      trailing={
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className={UNSURE_ROW_CLASS}
            data-focus-key={id}
            aria-label={`Edit ${domain}`}
            aria-disabled={unsure}
            onClick={() => {
              if (!unsure) onEdit()
            }}
          >
            Edit
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                variant="outline"
                className={UNSURE_ROW_CLASS}
                aria-label={`Remove ${domain}`}
                aria-disabled={unsure}
                onClick={(event) => {
                  if (unsure) event.preventDefault()
                }}
              >
                Remove
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
              <AlertDialogHeader>
                <AlertDialogTitle className="wrap-anywhere">{`Remove ${domain}?`}</AlertDialogTitle>
                <AlertDialogDescription>It will no longer be blocked.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
                <AlertDialogAction className="min-h-11" onClick={onRemove}>
                  Remove
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      }
    />
  )
}
