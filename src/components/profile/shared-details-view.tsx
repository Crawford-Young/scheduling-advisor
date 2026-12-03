import * as React from 'react'
import { useId } from 'react'
import { EventDetailsView } from '@/components/calendar/event-details-view'
import { ReadOnlyPlan } from '@/components/sessions/read-only-plan'
import type { DetailView } from '@/lib/detail-views'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { SharedDetailBlock } from '@/server/queries/profile'

const EXERCISE_HEADING = 'Exercise plan'

/**
 * A shared note, checklist or link as the calendar popover's read-only view.
 * Built field by field. Checklist items carry no id to another viewer, so the
 * key is the block id plus the position (the list is never reordered here).
 */
function toDetailView(block: SharedDetailBlock): DetailView | null {
  switch (block.kind) {
    case 'note':
      return { id: block.id, kind: 'note', text: block.text }
    case 'checklist':
      return {
        id: block.id,
        kind: 'checklist',
        label: block.label,
        items: block.items.map((item, index) => ({
          id: `${block.id}:${index}`,
          text: item.text,
          done: item.done,
        })),
      }
    case 'link':
      // The url is re-checked at render (`safeHttpsHref` in EventDetailsView).
      return { id: block.id, kind: 'link', label: block.label, url: block.url }
    case 'exercise':
      return null
  }
}

function SharedExercise({ plan }: { readonly plan: SessionPlan }): React.JSX.Element {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="border-border space-y-2 border-t px-3 py-2">
      {/* h2: the popover follows the profile's h1; plan items are h3 below it. */}
      <h2 id={headingId} className="text-foreground text-xs font-medium">
        {EXERCISE_HEADING}
      </h2>
      <ReadOnlyPlan plan={plan} />
    </section>
  )
}

/**
 * The profile week view's popover body for another person's event: the blocks
 * they shared, read-only (cybond-specs#8). The server already dropped every
 * hidden block and built each shared one field by field; this only renders.
 */
export function SharedDetailsView({
  blocks,
}: {
  readonly blocks: readonly SharedDetailBlock[]
}): React.JSX.Element | null {
  if (blocks.length === 0) return null
  const views = blocks.flatMap((block) => {
    const view = toDetailView(block)
    return view === null ? [] : [view]
  })
  const exercise = blocks.find(
    (block): block is Extract<SharedDetailBlock, { kind: 'exercise' }> => block.kind === 'exercise',
  )
  return (
    // Never wider than the library popover (w-72): shrinks to it and breaks
    // long words anywhere. Where the popover sits horizontally (it can run
    // past a 390 px viewport) is the library's placement, not this content's
    // width — tracked in issue #99.
    <div className="w-full max-w-full min-w-0 wrap-anywhere">
      {views.length > 0 && <EventDetailsView views={views} />}
      {exercise !== undefined && <SharedExercise plan={exercise.plan} />}
    </div>
  )
}
