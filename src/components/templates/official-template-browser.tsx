'use client'
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { SearchX, X } from 'lucide-react'
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  eventColorVariants,
  toast,
} from '@/lib/ui'
import { EventDetailsView } from '@/components/calendar/event-details-view'
import { EmptyPanel } from '@/components/common/empty-panel'
import { Row } from '@/components/ui-shims/row'
import { noticeActionError } from '@/lib/action-error-notice'
import { toDetailViews } from '@/lib/detail-views'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { missingGear, needsMarker, type SaveTemplateResult } from '@/lib/event-templates'
import {
  OFFICIAL_TEMPLATES,
  OFFICIAL_TEMPLATE_GROUPS,
  matchesOfficialTemplate,
  type OfficialTemplate,
} from '@/lib/official-templates'
import { formatDuration } from '@/lib/units'
import { cn } from '@/lib/utils'
import { colorName, knownColor } from './template-color'

// The Browse templates page's list: search, preview, save a copy, use. The save
// is the person's own `createTemplate`, handed in by the page; Use only opens the
// calendar's new-event form (`?template=`) and writes nothing.

const SAVE_FAILURE = 'Could not save. Try again.'

interface OfficialTemplateBrowserProps {
  /** Names of the gear the person lists; with none, no template is marked. */
  readonly ownedGear: readonly string[]
  readonly createTemplate: (input: unknown) => Promise<SaveTemplateResult>
}

export function OfficialTemplateBrowser({
  ownedGear,
  createTemplate,
}: OfficialTemplateBrowserProps): React.JSX.Element {
  const baseId = React.useId()
  const [query, setQuery] = React.useState('')
  const copyOf = useSaveCopies(createTemplate)
  const found = OFFICIAL_TEMPLATES.filter((template) => matchesOfficialTemplate(template, query))

  return (
    <div className="space-y-6">
      <Input
        type="search"
        aria-label="Search templates"
        placeholder="Search templates"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        className="h-11"
      />
      {OFFICIAL_TEMPLATE_GROUPS.map((group) => {
        const templates = found.filter((template) => template.group === group)
        if (templates.length === 0) return null
        const headingId = `${baseId}-${group}`
        return (
          <section key={group} aria-labelledby={headingId}>
            <h2 id={headingId} className="text-foreground text-lg font-semibold">
              {group}
            </h2>
            <ul aria-labelledby={headingId} className="divide-border divide-y">
              {templates.map((template) => (
                <li key={template.key}>
                  <OfficialTemplateRow
                    template={template}
                    missing={missingGear(template.needs, ownedGear)}
                    copy={copyOf(template)}
                  />
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      {/* Always mounted, so a screen reader hears each result arrive. */}
      <div role="status">
        {query.trim() !== '' && found.length > 0 && (
          <p className="sr-only">{`${counted(found.length, 'template').join('')} found`}</p>
        )}
        {found.length === 0 && (
          <EmptyPanel
            icon={SearchX}
            title="No templates found"
            description="Try another word, or clear the search."
            className="py-6"
          />
        )}
      </div>
    </div>
  )
}

function lengthText({ allDay, durationMinutes }: OfficialTemplate): string {
  return allDay ? 'All day' : formatDuration(durationMinutes)
}

function counted(count: number, noun: string): string[] {
  return count === 0 ? [] : [`${count} ${noun}${count === 1 ? '' : 's'}`]
}

/** What is inside: "1 checklist, 1 note". */
function contentsText(template: OfficialTemplate): string {
  const kinds = template.build().map((block) => block.kind)
  return [
    ...counted(kinds.filter((kind) => kind === 'checklist').length, 'checklist'),
    ...counted(kinds.filter((kind) => kind === 'note').length, 'note'),
  ].join(', ')
}

interface OfficialTemplateProps {
  readonly template: OfficialTemplate
  /** Gear it needs that the person doesn't list. */
  readonly missing: readonly string[]
  readonly copy: SaveCopy
}

function OfficialTemplateRow({
  template,
  missing,
  copy,
}: OfficialTemplateProps): React.JSX.Element {
  return (
    <Row
      leading={
        <span
          aria-hidden="true"
          className={cn(
            eventColorVariants({ color: knownColor(template.color) }),
            'size-3 shrink-0 rounded-full p-0',
          )}
        />
      }
      label={template.name}
      description={
        <>
          {`${lengthText(template)} · ${contentsText(template)}`}
          {missing.length > 0 && (
            <span className="text-foreground block">{needsMarker(missing)}</span>
          )}
        </>
      }
      trailing={
        <Dialog onOpenChange={copy.onOpenChange}>
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              aria-label={`Preview ${template.name}`}
            >
              Preview
            </Button>
          </DialogTrigger>
          {/* Scrolls when the window is shorter than the template (400% zoom). */}
          <DialogContent
            className={cn(DIALOG_GUTTER_CLASS, 'max-h-[calc(100dvh-2rem)] overflow-y-auto')}
          >
            <TemplatePreview template={template} missing={missing} copy={copy} />
          </DialogContent>
        </Dialog>
      }
    />
  )
}

type SaveState = 'idle' | 'pending' | 'saved'

const SAVE_LABELS: Readonly<Record<SaveState, string>> = {
  idle: 'Save to my templates',
  pending: 'Saving…',
  saved: 'Saved',
}

interface CopyStatus {
  readonly state: SaveState
  readonly error: string | null
}

const NOT_SAVED: CopyStatus = { state: 'idle', error: null }

interface SaveCopy extends CopyStatus {
  readonly save: () => Promise<void>
  readonly onOpenChange: (open: boolean) => void
}

/**
 * Each template's save, held by the page: it outlives the preview and a search
 * that takes the row away, so neither offers a second copy.
 */
function useSaveCopies(
  createTemplate: OfficialTemplateBrowserProps['createTemplate'],
): (template: OfficialTemplate) => SaveCopy {
  const router = useRouter()
  const [statuses, setStatuses] = React.useState<Readonly<Record<string, CopyStatus>>>({})
  const started = React.useRef(new Set<string>())
  const openKey = React.useRef<string | null>(null)
  const mounted = React.useRef(false)

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  return (template) => {
    const { key, name, title, durationMinutes, allDay, color, needs, build } = template
    const status = statuses[key] ?? NOT_SAVED

    const setStatus = (next: CopyStatus): void =>
      setStatuses((current) => ({ ...current, [key]: next }))
    const onScreen = (): boolean => mounted.current && openKey.current === key

    function onOpenChange(open: boolean): void {
      openKey.current = open ? key : null
      // An old failure isn't news when the preview opens again.
      if (open)
        setStatuses(({ [key]: old = NOT_SAVED, ...rest }) => ({
          ...rest,
          [key]: { ...old, error: null },
        }))
    }

    function refuse(text: string | null): void {
      started.current.delete(key)
      const shown = onScreen()
      setStatus({ state: 'idle', error: shown ? text : null })
      if (!shown && text !== null) toast.error(text)
    }

    async function save(): Promise<void> {
      if (started.current.has(key)) return
      started.current.add(key)
      setStatus({ state: 'pending', error: null })
      try {
        const result = await createTemplate({
          name,
          title,
          durationMinutes,
          allDay,
          color,
          needs,
          details: build(),
        })
        if ('error' in result) {
          refuse(result.code === 'cap' ? result.error : SAVE_FAILURE)
          return
        }
        setStatus({ state: 'saved', error: null })
        if (!onScreen()) toast.success(`Saved ${name} to your templates.`)
        // The page gone to meanwhile was read before the copy existed.
        if (!mounted.current) router.refresh()
      } catch (thrown) {
        refuse(noticeActionError(thrown) ? null : SAVE_FAILURE)
      }
    }

    return { ...status, save, onOpenChange }
  }
}

function TemplatePreview({ template, missing, copy }: OfficialTemplateProps): React.JSX.Element {
  const [views] = React.useState(() => toDetailViews(template.build()))

  return (
    <>
      {/* The side padding keeps the text clear of Close and its focus ring. */}
      <DialogHeader className="px-8 sm:pl-0">
        <DialogTitle>{template.name}</DialogTitle>
        <DialogDescription>
          {`${template.title} · ${lengthText(template)} · ${colorName(knownColor(template.color))}`}
        </DialogDescription>
      </DialogHeader>
      <DialogClose asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="absolute top-2 right-2 size-11"
          aria-label="Close"
        >
          <X aria-hidden="true" />
        </Button>
      </DialogClose>
      {missing.length > 0 && <p className="text-foreground text-sm">{needsMarker(missing)}</p>}
      <EventDetailsView views={views} />
      {/* `empty:sr-only`, not hidden: a region off the page may not be announced when it fills. */}
      <p role="status" className="text-foreground text-sm empty:sr-only">
        {copy.state === 'saved' && 'Saved to your templates.'}
      </p>
      <p role="alert" className="text-destructive-text text-sm empty:sr-only">
        {copy.error}
      </p>
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11"
          aria-disabled={copy.state !== 'idle'}
          onClick={() => void copy.save()}
        >
          {SAVE_LABELS[copy.state]}
        </Button>
        <Button asChild className="h-11">
          <Link href={`/calendar?template=${template.key}`}>Use</Link>
        </Button>
      </DialogFooter>
    </>
  )
}
