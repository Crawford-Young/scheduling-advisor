'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { noticeThen } from '@/lib/action-error-notice'
import { mayBeStored } from '@/lib/may-be-stored'
import type { SessionPlan, SessionRoute } from '@/lib/schemas/session-plan'
import {
  blankExercise,
  blankPlan,
  buildRoute,
  exerciseDraftOf,
  swapExercise,
  type ExerciseDraft,
  type PlanDraftProblem,
  type PlanField,
} from '@/lib/session-plan-draft'
import { saveSessionPlan } from '@/server/actions/session-plan'
import { messageOf } from './use-check-in-save'

const GENERIC_ERROR = 'Could not save the plan. Try again.'
/** The server refused what was sent, so the same save again is refused again. */
const INVALID_PLAN_ERROR = "This plan can't be saved as it is. Check what you changed."

export type MoveDirection = 'up' | 'down'

// Plan ids are free text (may hold spaces), so DOM ids use the position.
export function rowIdOf(baseId: string, index: number): string {
  return `${baseId}-${index}`
}

export function partIdOf(rowId: string, partIndex: number): string {
  return `${rowId}-part-${partIndex}`
}

export function fieldIdOf(ownerId: string, field: PlanField): string {
  return `${ownerId}-${field}`
}

export function moveIdOf(rowId: string, direction: MoveDirection): string {
  return `${rowId}-${direction}`
}

/** What the bar says went wrong, with a counter so the same text twice is announced again. */
export interface PlanEditorError {
  readonly text: string
  /** The field at fault, when the problem is one field's. */
  readonly problem: PlanDraftProblem | null
  readonly id: number
}

interface UsePlanEditorOptions {
  readonly eventId: string
  /**
   * The stored plan editing started from; null when the session has none. The
   * page can refresh while someone types, so the caller holds this and `route`
   * still for as long as the editor is open.
   */
  readonly base: SessionPlan | null
  /** The route to edit; null starts a first plan. */
  readonly route: SessionRoute | null
  readonly baseId: string
  /** The element focused when the editor opens on an existing plan. */
  readonly headingId: string
  readonly onSaved: (route: SessionRoute) => void
  readonly onCancel: () => void
  /** A save may or may not be stored: nothing more is sent until the page is reloaded. */
  readonly unsure: boolean
  readonly onUnsure: () => void
}

export interface PlanEditorState {
  readonly drafts: readonly ExerciseDraft[]
  /** The one open exercise, or null. */
  readonly openId: string | null
  readonly error: PlanEditorError | null
  readonly pending: boolean
  readonly toggle: (id: string) => void
  readonly change: (next: ExerciseDraft) => void
  readonly move: (index: number, direction: MoveDirection) => void
  readonly remove: (index: number) => void
  readonly swap: (index: number) => void
  readonly add: () => void
  /** Focuses the element with this DOM id once the current change is on screen. */
  readonly focusNext: (id: string) => void
  readonly save: () => void
}

/** `base` with the edited route in its place, or a plan of just that route. */
function planWith(base: SessionPlan | null, route: SessionRoute): SessionPlan {
  if (base === null) return { routes: [route] }
  const routes = base.routes.map((r) => (r.id === route.id ? route : r))
  return { routes: routes as SessionPlan['routes'] }
}

/** True when nobody changed anything: untouched exercises come back as the same objects. */
function isUnchanged(before: SessionRoute | null, after: SessionRoute): boolean {
  return (
    before !== null &&
    before.items.length === after.items.length &&
    before.items.every((item, index) => item === after.items[index])
  )
}

/** The plan editor's drafts, open row, focus moves, save and error. Saving never calls the AI. */
export function usePlanEditor({
  eventId,
  base,
  route,
  baseId,
  headingId,
  onSaved,
  onCancel,
  unsure,
  onUnsure,
}: UsePlanEditorOptions): PlanEditorState {
  // A first plan's route gets its id once, so a retry sends the same plan.
  const [head] = useState(() => route ?? blankPlan().routes[0])
  const [drafts, setDrafts] = useState<readonly ExerciseDraft[]>(() =>
    route === null ? [blankExercise()] : route.items.map(exerciseDraftOf),
  )
  const [openId, setOpenId] = useState(() => (route === null ? drafts[0]!.id : null))
  const [error, setError] = useState<PlanEditorError | null>(null)
  const [pending, startTransition] = useTransition()

  // Read after every render: a move, an added row or a problem names an element
  // that only exists (or only has its new place) once the change is on screen.
  const focusId = useRef<string | null>(
    route === null ? fieldIdOf(rowIdOf(baseId, 0), 'name') : headingId,
  )
  useEffect(() => {
    if (focusId.current === null) return
    const target = document.getElementById(focusId.current)
    target?.focus()
    // Focus alone counts a field behind the sticky bar as in view.
    target?.scrollIntoView({ block: 'nearest' })
    focusId.current = null
  })

  function focusNext(id: string): void {
    focusId.current = id
  }

  /** Every edit makes the last error stale. */
  function edit(next: readonly ExerciseDraft[]): void {
    setDrafts(next)
    setError(null)
  }

  function change(next: ExerciseDraft): void {
    edit(drafts.map((draft) => (draft.id === next.id ? next : draft)))
  }

  function move(index: number, direction: MoveDirection): void {
    const target = direction === 'up' ? index - 1 : index + 1
    const next = [...drafts]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    edit(next)
    // At an edge the pressed button stops working, so focus goes to the other one.
    const atEdge = direction === 'up' ? target === 0 : target === drafts.length - 1
    const other = direction === 'up' ? 'down' : 'up'
    focusNext(moveIdOf(rowIdOf(baseId, target), atEdge ? other : direction))
  }

  function remove(index: number): void {
    edit(drafts.filter((_, i) => i !== index))
    // The removed row's button is gone; keep focus inside the editor.
    focusNext(headingId)
  }

  function swap(index: number): void {
    const swapped = swapExercise(drafts[index]!)
    edit(drafts.map((draft, i) => (i === index ? swapped : draft)))
    setOpenId(swapped.id)
    focusNext(fieldIdOf(rowIdOf(baseId, index), 'name'))
  }

  function add(): void {
    const added = blankExercise()
    edit([...drafts, added])
    setOpenId(added.id)
    focusNext(fieldIdOf(rowIdOf(baseId, drafts.length), 'name'))
  }

  function showError(text: string, problem: PlanDraftProblem | null): void {
    setError((current) => ({ text, problem, id: (current?.id ?? 0) + 1 }))
  }

  function showProblem(problem: PlanDraftProblem): void {
    const index = drafts.findIndex((draft) => draft.id === problem.itemId)
    const partIndex = drafts[index]!.parts.findIndex((part) => part.id === problem.partId)
    const rowId = rowIdOf(baseId, index)
    setOpenId(problem.itemId)
    showError(problem.message, problem)
    focusNext(fieldIdOf(partIndex < 0 ? rowId : partIdOf(rowId, partIndex), problem.field))
  }

  function save(): void {
    // The button uses aria-disabled, not disabled (which drops focus), so a
    // press while pending or unsure still lands here.
    if (pending || unsure) return
    const built = buildRoute(head, drafts)
    if ('problem' in built) {
      showProblem(built.problem)
      return
    }
    if (isUnchanged(route, built.route)) {
      onCancel()
      return
    }
    const plan = planWith(base, built.route)
    startTransition(async () => {
      const result = await saveSessionPlan({ eventId, base, plan }).catch((thrown: unknown) =>
        mayBeStored(thrown) ? ('unsure' as const) : noticeThen(null)(thrown),
      )
      // Each outcome in a transition of its own (an update after an await is
      // otherwise urgent): the error never shows a moment before the save stops
      // being pending, and the old plan never shows before the saved one.
      startTransition(() => {
        if (result === 'unsure') onUnsure()
        else if (result === null) showError(GENERIC_ERROR, null)
        else if ('error' in result) showError(messageOf(result, INVALID_PLAN_ERROR), null)
        else onSaved(built.route)
      })
    })
  }

  return {
    drafts,
    openId,
    error,
    pending,
    toggle: (id) => setOpenId((current) => (current === id ? null : id)),
    change,
    move,
    remove,
    swap,
    add,
    focusNext,
    save,
  }
}
