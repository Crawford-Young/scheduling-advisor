'use client'

import * as React from 'react'
import { useId } from 'react'
import { Plus } from 'lucide-react'
import { StickyActionBar } from '@/components/ui-shims/sticky-action-bar'
import { Button } from '@/lib/ui'
import { cn } from '@/lib/utils'
import {
  MAX_ITEMS_PER_ROUTE,
  type SessionPlan,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { PlanEditorRow } from './plan-editor-row'
import { rowIdOf, usePlanEditor } from './use-plan-editor'

const SCOPE_LINE = 'This changes this session only.'
const REPLACED_LINE =
  "If you later change this series' time, days, length or end date, you'll lose what you change here."
const FULL_REASON = `A plan can have at most ${MAX_ITEMS_PER_ROUTE} exercises.`

interface PlanEditorProps {
  readonly eventId: string
  /** The stored plan, sent back so a save never undoes a change made elsewhere. */
  readonly base: SessionPlan | null
  /** The route to edit; null writes a first plan. */
  readonly route: SessionRoute | null
  /** A later change to the series' time, days, length or end date would replace this session. */
  readonly replacedBySeriesEdit: boolean
  /** Called with the saved route. */
  readonly onSaved: (route: SessionRoute) => void
  /** Called when editing ends with nothing to save. */
  readonly onCancel: () => void
  /** The page's own lines above the plan. */
  readonly children?: React.ReactNode
}

/**
 * Editing one route of a session's plan by hand (cybond-specs#2): the page's
 * content and its action bar while editing. It changes this session only.
 */
export function PlanEditor({
  eventId,
  base,
  route,
  replacedBySeriesEdit,
  onSaved,
  onCancel,
  children,
}: PlanEditorProps): React.JSX.Element {
  const baseId = useId()
  const headingId = `${baseId}-heading`
  const replacedId = `${baseId}-replaced`
  const fullId = `${baseId}-full`
  const editor = usePlanEditor({ eventId, base, route, baseId, headingId, onSaved, onCancel })
  const { drafts, openId, error, pending } = editor
  const isFull = drafts.length >= MAX_ITEMS_PER_ROUTE
  return (
    <>
      <div
        // Nothing typed while a save runs could reach it, so nothing can be typed.
        inert={pending}
        className={cn(
          'mx-auto w-full max-w-2xl space-y-6 pb-6 md:pb-(--fab-clearance) lg:max-w-5xl',
          // A focused control scrolls clear of the sticky bar, with room for the
          // error under it and the line the bar grows by, and keeps its label.
          '[&_:is(button,input,textarea)]:scroll-mt-10',
          '[&_:is(button,input,textarea)]:scroll-mb-[calc(var(--sticky-action-bar-height,0px)+--spacing(24))]',
        )}
      >
        {children}
        <section aria-labelledby={headingId} className="max-w-3xl space-y-2">
          <h2
            id={headingId}
            tabIndex={-1}
            // Edit plan moves focus here, so the line is heard too.
            aria-describedby={replacedBySeriesEdit ? replacedId : undefined}
            className="text-lg font-semibold focus-visible:outline-none"
          >
            {base === null ? 'Write a plan' : 'Edit plan'}
          </h2>
          {replacedBySeriesEdit && (
            <p id={replacedId} className="text-muted-foreground text-sm">
              {REPLACED_LINE}
            </p>
          )}
          <ol aria-label="Exercises" className="divide-border divide-y">
            {drafts.map((draft, index) => (
              <PlanEditorRow
                key={draft.id}
                rowId={rowIdOf(baseId, index)}
                index={index}
                count={drafts.length}
                draft={draft}
                open={openId === draft.id}
                problem={error?.problem?.itemId === draft.id ? error.problem : null}
                onToggle={() => editor.toggle(draft.id)}
                onChange={editor.change}
                onMove={(direction) => editor.move(index, direction)}
                onRemove={() => editor.remove(index)}
                onSwap={() => editor.swap(index)}
                focusNext={editor.focusNext}
              />
            ))}
          </ol>
          <Button
            type="button"
            variant="outline"
            className="h-11"
            aria-disabled={isFull}
            aria-describedby={isFull ? fullId : undefined}
            onClick={isFull ? undefined : editor.add}
          >
            <Plus aria-hidden="true" className="size-4" />
            Add exercise
          </Button>
          {isFull && (
            <p id={fullId} className="text-muted-foreground text-sm">
              {FULL_REASON}
            </p>
          )}
        </section>
      </div>
      <StickyActionBar label="Session actions" className="mt-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center gap-x-3 gap-y-2 lg:max-w-5xl">
          <Button
            type="button"
            size="lg"
            className="flex-1 px-4 sm:flex-none"
            aria-disabled={pending}
            onClick={editor.save}
          >
            {pending ? 'Saving…' : 'Save plan'}
          </Button>
          <Button
            type="button"
            size="lg"
            variant="outline"
            className="flex-1 px-4 sm:flex-none"
            aria-disabled={pending}
            onClick={pending ? undefined : onCancel}
          >
            Cancel
          </Button>
          <p className="text-muted-foreground w-full text-sm sm:w-auto">{SCOPE_LINE}</p>
          {/* Always mounted so it is a live region before text arrives; the text sits in a
              span keyed by a counter, so the same message twice is a new node, announced again. */}
          <p role="alert" className="text-destructive-text w-full text-sm empty:hidden">
            {error !== null && <span key={error.id}>{error.text}</span>}
          </p>
        </div>
      </StickyActionBar>
    </>
  )
}
