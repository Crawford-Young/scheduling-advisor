'use client'

import * as React from 'react'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Plus, X } from 'lucide-react'
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/lib/ui'
import { addGear, removeGear } from '@/server/actions/gear'
import {
  GEAR_GROUPS,
  GEAR_GROUP_LABELS,
  MAX_GEAR_NAME_LENGTH,
  addGearSchema,
  duplicateGearError,
  gearKey,
  groupGear,
  type GearGroup,
  type GearGroupView,
  type GearItem,
} from '@/lib/gear'

const SAVE_ERROR = 'Could not save. Try again.'
const HEADING_ID = 'me-gear'
const GROUP_HEADING_ID_PREFIX = 'me-gear-group-'
const REMOVE_ID_PREFIX = 'me-gear-remove-'
const SUGGESTION_ID_PREFIX = 'me-gear-suggestion-'
const INPUT_ID = 'me-gear-name'
const ERROR_ID = 'me-gear-error'
const DEFAULT_GROUP: GearGroup = 'workout'
// An item shown before its save answers carries this in place of a row id.
const PENDING_ID_PREFIX = 'pending-'
// Refusals that tell the person what to change; their message is shown as is.
const REFUSAL_CODES: ReadonlySet<string> = new Set(['invalid', 'duplicate', 'cap'])
const ICON_CLASS = 'h-4 w-4'
const HELP_CLASS = 'text-muted-foreground text-sm'

interface MyGearProps {
  readonly items: readonly GearItem[]
}

interface Notice {
  /** Keys the alert, so a repeat of the same message is announced again. */
  readonly attempt: number
  readonly message: string
  /** True when the name field itself is what needs changing. */
  readonly field: boolean
}

function isPending(id: string): boolean {
  return id.startsWith(PENDING_ID_PREFIX)
}

/**
 * Puts back an item whose remove failed, keeping one chip per name. The name
 * may be listed again by now: a re-add still waiting on its save gives way to
 * the row that never left, and one that has saved stands as it is.
 */
function restore(latest: readonly GearItem[], item: GearItem, index: number): readonly GearItem[] {
  const twin = latest.find((listed) => gearKey(listed.name) === gearKey(item.name))
  if (twin === undefined) return [...latest.slice(0, index), item, ...latest.slice(index)]
  if (!isPending(twin.id)) return latest
  return latest.map((listed) => (listed === twin ? item : listed))
}

/** A suggestion button's id: its place among the suggestions its group shows now. */
function suggestionId(group: GearGroup, position: number): string {
  return `${SUGGESTION_ID_PREFIX}${group}-${position}`
}

/**
 * "My gear" on the Me tab: what the person owns, in five groups, with one-tap
 * suggestions and an add form. Owner-only (docs/agents/gear.md). Each add or
 * remove is saved on its own and shown at once; a save that fails puts the
 * list back and says so in a re-announced alert, and a refusal (a name already
 * listed, the item cap, a name that cannot be used) shows its own reason.
 */
export function MyGear({ items: savedItems }: MyGearProps): React.JSX.Element {
  const [items, setItems] = useState<readonly GearItem[]>(savedItems)
  const [group, setGroup] = useState<GearGroup>(savedItems.at(-1)?.group ?? DEFAULT_GROUP)
  const [name, setName] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const attempt = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  // The id of an element to focus once it is on the page: a chip that is not rendered yet.
  const focusOnceShown = useRef<string | null>(null)
  // Adds whose save has not answered yet.
  const addsInFlight = useRef(0)
  const [, startSaving] = useTransition()

  useEffect(() => {
    if (focusOnceShown.current === null) return
    document.getElementById(focusOnceShown.current)?.focus()
    focusOnceShown.current = null
  })

  const views = groupGear(items)
  const fieldError = notice?.field === true

  function begin(): number {
    attempt.current += 1
    setNotice(null)
    setAnnouncement('')
    return attempt.current
  }

  /** Shows the item at once and saves it. Returns the id its chip carries until the save answers. */
  function add(itemName: string, itemGroup: GearGroup, typed: string | null): string {
    const current = begin()
    const pendingId = `${PENDING_ID_PREFIX}${current}`
    setItems((latest) => [...latest, { id: pendingId, name: itemName, group: itemGroup }])
    addsInFlight.current += 1
    startSaving(async () => {
      let result: Awaited<ReturnType<typeof addGear>> | null
      try {
        result = await addGear({ name: itemName, group: itemGroup })
      } catch {
        result = null
      }
      addsInFlight.current -= 1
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
        // A refusal raised against the field while this save was open is out of date now.
        setNotice((latest) => (latest?.field === true ? null : latest))
        setAnnouncement(`Added ${saved.name} to ${GEAR_GROUP_LABELS[saved.group]}`)
        return
      }
      // The chip about to go may hold focus: the last suggestion of a group hands it there.
      if (document.activeElement?.id === `${REMOVE_ID_PREFIX}${pendingId}`) {
        inputRef.current?.focus()
      }
      setItems((latest) => latest.filter((item) => item.id !== pendingId))
      // Hand the typed text back unless the person has started on something else.
      if (typed !== null) setName((latest) => (latest === '' ? typed : latest))
      const message = result && REFUSAL_CODES.has(result.code) ? result.error : SAVE_ERROR
      setNotice({ attempt: current, message, field: false })
    })
    return pendingId
  }

  /**
   * Adding a suggestion takes its button away, so focus moves first: to the
   * next suggestion in the group, else the one before, else (none left) the
   * new item's remove button once it shows.
   */
  function addSuggestion(view: GearGroupView, suggestion: string, position: number): void {
    const neighbour = position + 1 < view.suggestions.length ? position + 1 : position - 1
    const target = document.getElementById(suggestionId(view.group, neighbour))
    target?.focus()
    const pendingId = add(suggestion, view.group, null)
    if (target === null) focusOnceShown.current = `${REMOVE_ID_PREFIX}${pendingId}`
  }

  /** A name the form will not send: the reason shows against the field. */
  function refuse(message: string): void {
    setNotice({ attempt: begin(), message, field: true })
  }

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    // A second Enter or click lands on the field the first one just emptied: nothing to refuse.
    if (name === '' && addsInFlight.current > 0) return
    const parsed = addGearSchema.safeParse({ name, group })
    if (!parsed.success) {
      refuse(parsed.error.issues.map((issue) => issue.message).join('; '))
      return
    }
    const existing = items.find((item) => gearKey(item.name) === parsed.data.nameKey)
    if (existing) {
      refuse(duplicateGearError(existing.group))
      return
    }
    setName('')
    add(parsed.data.name, parsed.data.group, name)
  }

  /** Focus goes to the next item's remove button, else the one before, else the name field. */
  function moveFocusFrom(id: string): void {
    const order = views.flatMap((view) => view.items)
    const position = order.findIndex((item) => item.id === id)
    const neighbour = order[position + 1] ?? order[position - 1]
    const target = neighbour
      ? document.getElementById(`${REMOVE_ID_PREFIX}${neighbour.id}`)
      : inputRef.current
    target?.focus()
  }

  function remove(item: GearItem): void {
    if (isPending(item.id)) return
    const current = begin()
    const index = items.findIndex((listed) => listed.id === item.id)
    moveFocusFrom(item.id)
    setItems((latest) => latest.filter((listed) => listed.id !== item.id))
    startSaving(async () => {
      let failed: boolean
      try {
        failed = 'error' in (await removeGear({ id: item.id }))
      } catch {
        failed = true
      }
      if (failed) {
        setItems((latest) => restore(latest, item, index))
        setNotice({ attempt: current, message: SAVE_ERROR, field: false })
        return
      }
      setAnnouncement(`Removed ${item.name}`)
    })
  }

  return (
    <section aria-labelledby={HEADING_ID} className="relative space-y-4">
      <div className="space-y-1">
        <h2 id={HEADING_ID} className="text-foreground text-base font-semibold">
          My gear
        </h2>
        <p className={HELP_CLASS}>Private. Friends never see this.</p>
        {items.length === 0 && (
          <p className={HELP_CLASS}>Add what you have and plans will only ask for it.</p>
        )}
      </div>
      <div className="space-y-3">
        {views.map((view) => {
          const headingId = `${GROUP_HEADING_ID_PREFIX}${view.group}`
          return (
            <div key={view.group} className="space-y-2">
              <h3 id={headingId} className="text-foreground text-sm font-medium">
                {view.label}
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
                        id={suggestionId(view.group, position)}
                        className="h-11 rounded-full border-dashed"
                        aria-label={`Add ${suggestion.toLowerCase()} to ${view.label}`}
                        onClick={() => addSuggestion(view, suggestion, position)}
                      >
                        <Plus aria-hidden="true" className={ICON_CLASS} />
                        {suggestion}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })}
      </div>
      <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-48 space-y-1">
          <Label htmlFor={INPUT_ID}>Add gear</Label>
          <Input
            ref={inputRef}
            id={INPUT_ID}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={MAX_GEAR_NAME_LENGTH}
            autoComplete="off"
            className="h-11"
            aria-invalid={fieldError || undefined}
            aria-describedby={fieldError ? ERROR_ID : undefined}
          />
        </div>
        <Select
          value={group}
          onValueChange={(value) => setGroup(GEAR_GROUPS.find((known) => known === value) ?? group)}
        >
          <SelectTrigger aria-label="Group" className="h-11 w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {GEAR_GROUPS.map((known) => (
              <SelectItem key={known} value={known}>
                {GEAR_GROUP_LABELS[known]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="submit" className="h-11">
          Add
        </Button>
      </form>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {notice !== null && (
        <p
          key={notice.attempt}
          id={ERROR_ID}
          role="alert"
          className="text-destructive-text text-xs"
        >
          {notice.message}
        </p>
      )}
    </section>
  )
}
