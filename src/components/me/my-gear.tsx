'use client'

import * as React from 'react'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Plus, X } from 'lucide-react'
import { Button, Input, Label } from '@/lib/ui'
import { addGear, removeGear } from '@/server/actions/gear'
import {
  GEAR_OTHER_LABEL,
  addGearSchema,
  duplicateGearError,
  gearKey,
  type MyGearView,
  type SavedGearItem,
} from '@/lib/gear'

const SAVE_ERROR = 'Could not save. Try again.'
const HEADING_ID = 'me-gear'
const SECTION_HEADING_ID_PREFIX = 'me-gear-section-'
const REMOVE_ID_PREFIX = 'me-gear-remove-'
const SUGGESTION_ID_PREFIX = 'me-gear-suggestion-'
const INPUT_ID_PREFIX = 'me-gear-name-'
const ERROR_ID_PREFIX = 'me-gear-error-'
// Other's key among the sections: series ids are uuids, so it never meets one.
const OTHER_KEY = 'other'
// An item shown before its save answers carries this in place of a row id.
const PENDING_ID_PREFIX = 'pending-'
// Refusals that tell the person what to change; their message is shown as is.
const REFUSAL_CODES: ReadonlySet<string> = new Set(['invalid', 'duplicate', 'cap', 'not_found'])
const ICON_CLASS = 'h-4 w-4'
const HELP_CLASS = 'text-muted-foreground text-sm'

interface MyGearProps {
  readonly gear: MyGearView
}

/** One section as shown: a marked activity, or Other (`seriesId` null). */
interface SectionView {
  /** The series id, or `OTHER_KEY`: keys the section's ids and its field. */
  readonly key: string
  readonly seriesId: string | null
  readonly title: string
  readonly items: readonly SavedGearItem[]
  /** The activity's suggestions not owned yet, in any section. */
  readonly suggestions: readonly string[]
}

/** A saved add the status region announces (titled when shown). */
interface SaidAdded {
  readonly added: SavedGearItem
}

/** A removed name the status region announces. */
interface SaidRemoved {
  readonly removed: string
}

/** What the status region says: a saved add, a removed name, or nothing. */
type Said = SaidAdded | SaidRemoved | null

interface Notice {
  /** Keys the alert, so a repeat of the same message is announced again. */
  readonly attempt: number
  readonly message: string
  /** True when the section's name field itself is what needs changing. */
  readonly field: boolean
  /** The section the alert shows in. */
  readonly section: string
}

function isPending(id: string): boolean {
  return id.startsWith(PENDING_ID_PREFIX)
}

function sectionKey(seriesId: string | null): string {
  return seriesId ?? OTHER_KEY
}

/** Every item with the series it is filed under: each section's in order, then Other's. */
function flatten(gear: MyGearView): readonly SavedGearItem[] {
  return [
    ...gear.sections.flatMap((section) =>
      section.items.map((item) => ({ ...item, seriesId: section.seriesId })),
    ),
    ...gear.other.map((item) => ({ ...item, seriesId: null })),
  ]
}

/**
 * Puts back an item whose remove failed, keeping one chip per name. The name
 * may be listed again by now: a re-add still waiting on its save gives way to
 * the row that never left, and one that has saved stands as it is.
 */
function restore(
  latest: readonly SavedGearItem[],
  item: SavedGearItem,
  index: number,
): readonly SavedGearItem[] {
  const twin = latest.find((listed) => gearKey(listed.name) === gearKey(item.name))
  if (twin === undefined) return [...latest.slice(0, index), item, ...latest.slice(index)]
  if (!isPending(twin.id)) return latest
  return latest.map((listed) => (listed === twin ? item : listed))
}

/**
 * The page's new list, less the items whose remove is still open, plus the
 * adds still open that it does not hold yet (one chip per name, as ever).
 */
function resync(
  fresh: readonly SavedGearItem[],
  latest: readonly SavedGearItem[],
  removing: ReadonlySet<string>,
): readonly SavedGearItem[] {
  const kept = fresh.filter((item) => !removing.has(item.id))
  const keys = new Set(kept.map((item) => gearKey(item.name)))
  const open = latest.filter((item) => isPending(item.id) && !keys.has(gearKey(item.name)))
  return [...kept, ...open]
}

/** How names compare when read out: spacing and case aside. */
function spoken(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * The marked sections, each titled as shown: its title, numbered from 2 when
 * an earlier section (Other counted first) is already called that, so no two
 * groups, fields or buttons share a name.
 */
function namedSections(gear: MyGearView): MyGearView['sections'] {
  const used = new Set([spoken(GEAR_OTHER_LABEL)])
  return gear.sections.map((section) => {
    let title = section.title
    for (let count = 2; used.has(spoken(title)); count += 1) title = `${section.title} (${count})`
    used.add(spoken(title))
    return { ...section, title }
  })
}

/** A suggestion button's id: its place among the suggestions its section shows now. */
function suggestionId(key: string, position: number): string {
  return `${SUGGESTION_ID_PREFIX}${key}-${position}`
}

/**
 * "My gear" on the Me tab: what the person owns, in one section per activity
 * they marked "Uses gear" and Other, each with its own add field and one-tap
 * suggestions. Owner-only (docs/agents/gear.md). Each add or remove is saved on
 * its own and shown at once; a save that fails puts the list back and says so
 * in a re-announced alert in its section, and a refusal (a name already listed,
 * the item cap, a name that cannot be used, an activity no longer marked) shows
 * its own reason.
 */
export function MyGear({ gear }: MyGearProps): React.JSX.Element {
  const [items, setItems] = useState<readonly SavedGearItem[]>(() => flatten(gear))
  // The view the list was last taken from, and the items whose remove is still open.
  const [shownView, setShownView] = useState(gear)
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set())
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({})
  const [notice, setNotice] = useState<Notice | null>(null)
  const [said, setSaid] = useState<Said>(null)
  const attempt = useRef(0)
  // The id of an element to focus once it is on the page: a chip that is not rendered yet.
  const focusOnceShown = useRef<string | null>(null)
  // Adds per section whose save has not answered yet.
  const addsInFlight = useRef(new Map<string, number>())
  const [, startSaving] = useTransition()

  useEffect(() => {
    if (focusOnceShown.current === null) return
    document.getElementById(focusOnceShown.current)?.focus()
    focusOnceShown.current = null
  })

  // A new view from the page (after revalidatePath): take its list, keeping open saves (during render).
  if (shownView !== gear) {
    setShownView(gear)
    setItems((latest) => resync(flatten(gear), latest, removing))
  }

  const sections = namedSections(gear)
  // An item whose series is not among the marked ones shows under Other, as on the server.
  const homeOf = (item: SavedGearItem) =>
    sections.find((section) => section.seriesId === item.seriesId)
  const shownUnder = (item: SavedGearItem): string | null => homeOf(item)?.seriesId ?? null
  const titleOf = (item: SavedGearItem): string => homeOf(item)?.title ?? GEAR_OTHER_LABEL
  const ownedKeys = new Set(items.map((item) => gearKey(item.name)))
  const views: readonly SectionView[] = [
    ...sections.map((section) => ({
      key: section.seriesId,
      seriesId: section.seriesId,
      title: section.title,
      items: items.filter((item) => shownUnder(item) === section.seriesId),
      suggestions: section.suggestions.filter((name) => !ownedKeys.has(gearKey(name))),
    })),
    {
      key: OTHER_KEY,
      seriesId: null,
      title: GEAR_OTHER_LABEL,
      items: items.filter((item) => shownUnder(item) === null),
      suggestions: [],
    },
  ]

  function begin(): number {
    attempt.current += 1
    setNotice(null)
    setSaid(null)
    return attempt.current
  }

  function setName(key: string, next: (latest: string) => string): void {
    setTyped((latest) => ({ ...latest, [key]: next(latest[key] ?? '') }))
  }

  function inputOf(key: string): HTMLElement | null {
    return document.getElementById(`${INPUT_ID_PREFIX}${key}`)
  }

  function countAdd(key: string, change: number): void {
    const open = addsInFlight.current
    open.set(key, (open.get(key) ?? 0) + change)
  }

  /** Shows the item at once and saves it. Returns the id its chip carries until the save answers. */
  function add(itemName: string, seriesId: string | null, typed: string | null): string {
    const current = begin()
    const key = sectionKey(seriesId)
    const pendingId = `${PENDING_ID_PREFIX}${current}`
    setItems((latest) => [...latest, { id: pendingId, name: itemName, seriesId }])
    countAdd(key, 1)
    startSaving(async () => {
      let result: Awaited<ReturnType<typeof addGear>> | null
      try {
        result = await addGear({ name: itemName, seriesId })
      } catch {
        result = null
      }
      countAdd(key, -1)
      if (result && 'data' in result) {
        const saved = result.data
        // The pending chip may have given way to a restored row (a remove that failed
        // in between), so the saved row takes the place of whichever holds the name.
        const savedKey = gearKey(saved.name)
        setItems((latest) =>
          latest.map((item) =>
            item.id === pendingId || gearKey(item.name) === savedKey ? saved : item,
          ),
        )
        // A refusal raised against a field while this save was open is out of date now.
        setNotice((latest) => (latest?.field === true ? null : latest))
        setSaid({ added: saved })
        return
      }
      // The chip about to go may hold focus: the last suggestion of a section hands it there.
      if (document.activeElement?.id === `${REMOVE_ID_PREFIX}${pendingId}`) {
        inputOf(key)?.focus()
      }
      setItems((latest) => latest.filter((item) => item.id !== pendingId))
      // Hand the typed text back unless the person has started on something else.
      if (typed !== null) setName(key, (latest) => (latest === '' ? typed : latest))
      const message = result && REFUSAL_CODES.has(result.code) ? result.error : SAVE_ERROR
      setNotice({ attempt: current, message, field: false, section: key })
    })
    return pendingId
  }

  /**
   * Adding a suggestion takes its button away, so focus moves first: to the
   * next suggestion in the section, else the one before, else (none left) the
   * new item's remove button once it shows.
   */
  function addSuggestion(view: SectionView, suggestion: string, position: number): void {
    const neighbour = position + 1 < view.suggestions.length ? position + 1 : position - 1
    const target = document.getElementById(suggestionId(view.key, neighbour))
    target?.focus()
    const pendingId = add(suggestion, view.seriesId, null)
    if (target === null) focusOnceShown.current = `${REMOVE_ID_PREFIX}${pendingId}`
  }

  /** A name the form will not send: the reason shows against the section's field. */
  function refuse(key: string, message: string): void {
    setNotice({ attempt: begin(), message, field: true, section: key })
  }

  function submit(view: SectionView, event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const name = typed[view.key] ?? ''
    // A second Enter or click lands on the field the first one just emptied: nothing to refuse.
    if (name === '' && (addsInFlight.current.get(view.key) ?? 0) > 0) return
    const parsed = addGearSchema.safeParse({ name, seriesId: view.seriesId })
    if (!parsed.success) {
      refuse(view.key, parsed.error.issues.map((issue) => issue.message).join('; '))
      return
    }
    const existing = items.find((item) => gearKey(item.name) === parsed.data.nameKey)
    if (existing) {
      refuse(view.key, duplicateGearError(titleOf(existing)))
      return
    }
    setName(view.key, () => '')
    add(parsed.data.name, view.seriesId, name)
  }

  /** Focus goes to the next item's remove button, else the one before, else the section's field. */
  function moveFocusFrom(item: SavedGearItem): void {
    const order = views.flatMap((view) => view.items)
    const position = order.findIndex((listed) => listed.id === item.id)
    const neighbour = order[position + 1] ?? order[position - 1]
    const target = neighbour
      ? document.getElementById(`${REMOVE_ID_PREFIX}${neighbour.id}`)
      : inputOf(sectionKey(shownUnder(item)))
    target?.focus()
  }

  function remove(item: SavedGearItem): void {
    if (isPending(item.id)) return
    const current = begin()
    const index = items.findIndex((listed) => listed.id === item.id)
    const key = sectionKey(shownUnder(item))
    moveFocusFrom(item)
    setItems((latest) => latest.filter((listed) => listed.id !== item.id))
    setRemoving((latest) => new Set(latest).add(item.id))
    startSaving(async () => {
      let failed: boolean
      try {
        failed = 'error' in (await removeGear({ id: item.id }))
      } catch {
        failed = true
      }
      setRemoving((latest) => new Set([...latest].filter((id) => id !== item.id)))
      if (failed) {
        setItems((latest) => restore(latest, item, index))
        setNotice({ attempt: current, message: SAVE_ERROR, field: false, section: key })
        return
      }
      setSaid({ removed: item.name })
    })
  }

  return (
    <section aria-labelledby={HEADING_ID} className="relative space-y-4">
      <div className="space-y-1">
        <h2 id={HEADING_ID} className="text-foreground text-base font-semibold">
          My gear
        </h2>
        <p className={HELP_CLASS}>Private. Friends never see this.</p>
        {items.length === 0 && <p className={HELP_CLASS}>Add the equipment you have.</p>}
        {gear.sections.length === 0 && (
          <p className={HELP_CLASS}>
            Turn on &quot;Uses gear&quot; for a habit or series to give it a section here.
          </p>
        )}
      </div>
      <div className="space-y-6">
        {views.map((view) => {
          const headingId = `${SECTION_HEADING_ID_PREFIX}${view.key}`
          const inputId = `${INPUT_ID_PREFIX}${view.key}`
          const errorId = `${ERROR_ID_PREFIX}${view.key}`
          const shownNotice = notice?.section === view.key ? notice : null
          const fieldError = shownNotice?.field === true
          return (
            <div key={view.key} role="group" aria-labelledby={headingId} className="space-y-2">
              <h3 id={headingId} className="text-foreground text-sm font-medium">
                {view.title}
              </h3>
              {view.items.length === 0 && view.suggestions.length === 0 ? (
                <p className={HELP_CLASS}>Nothing yet</p>
              ) : (
                <ul aria-labelledby={headingId} className="flex flex-wrap gap-2">
                  {view.items.map((item) => (
                    <li
                      key={gearKey(item.name)}
                      className="bg-secondary text-secondary-foreground inline-flex h-11 max-w-full items-center rounded-full pl-4 text-sm"
                    >
                      <span className="min-w-0 truncate">{item.name}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        id={`${REMOVE_ID_PREFIX}${item.id}`}
                        className="h-11 w-11 shrink-0 rounded-full"
                        aria-label={`Remove ${item.name}`}
                        aria-disabled={isPending(item.id)}
                        onClick={() => remove(item)}
                      >
                        <X aria-hidden="true" className={ICON_CLASS} />
                      </Button>
                    </li>
                  ))}
                  {view.suggestions.map((suggestion, position) => (
                    <li key={`suggestion-${suggestion}`}>
                      <Button
                        type="button"
                        variant="outline"
                        id={suggestionId(view.key, position)}
                        className="h-11 rounded-full border-dashed"
                        aria-label={`Add ${suggestion.toLowerCase()} to ${view.title}`}
                        onClick={() => addSuggestion(view, suggestion, position)}
                      >
                        <Plus aria-hidden="true" className={ICON_CLASS} />
                        {suggestion}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={(event) => submit(view, event)} noValidate className="space-y-1">
                <Label htmlFor={inputId}>Add to {view.title}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id={inputId}
                    value={typed[view.key] ?? ''}
                    onChange={(event) => setName(view.key, () => event.target.value)}
                    autoComplete="off"
                    className="h-11 min-w-0 flex-1"
                    aria-invalid={fieldError || undefined}
                    aria-describedby={fieldError ? errorId : undefined}
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    className="h-11 shrink-0"
                    aria-label={`Add to ${view.title}`}
                  >
                    <Plus aria-hidden="true" className={ICON_CLASS} />
                    Add
                  </Button>
                </div>
              </form>
              {shownNotice !== null && (
                <p
                  key={shownNotice.attempt}
                  id={errorId}
                  role="alert"
                  className="text-destructive-text text-xs"
                >
                  {shownNotice.message}
                </p>
              )}
            </div>
          )
        })}
      </div>
      <p role="status" className="sr-only">
        {said === null
          ? ''
          : 'added' in said
            ? `Added ${said.added.name} to ${titleOf(said.added)}`
            : `Removed ${said.removed}`}
      </p>
    </section>
  )
}
