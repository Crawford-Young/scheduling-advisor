'use client'
import * as React from 'react'
import { Check, Plus } from 'lucide-react'
import { Button, Input, Label } from '@/lib/ui'
import { addTemplateNeed, offeredGear } from '@/lib/event-templates'
import { cn } from '@/lib/utils'

// "Gear needed" in the template dialog: what the person owns as choices to tap,
// so a template reuses the exact name on their list, and a field for anything
// else. A choice stays in place when it is unchosen, so focus never moves. The
// dialog holds the values and saves them (docs/agents/event-templates.md).

const FIELD_LABEL = 'Gear needed'

interface TemplateNeedsFieldProps {
  readonly inputId: string
  readonly needs: readonly string[]
  readonly onNeedsChange: (needs: readonly string[]) => void
  /** The name being typed; one left here is added when the dialog saves. */
  readonly text: string
  readonly onTextChange: (text: string) => void
  /** Names of the gear the person lists. */
  readonly ownedGear: readonly string[]
  readonly error: string | undefined
  readonly onError: (error: string | undefined) => void
}

export function TemplateNeedsField({
  inputId,
  needs,
  onNeedsChange,
  text,
  onTextChange,
  ownedGear,
  error,
  onError,
}: TemplateNeedsFieldProps): React.JSX.Element {
  const labelId = `${inputId}-label`
  const errorId = `${inputId}-error`
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [choices, setChoices] = React.useState(() => offeredGear(needs, ownedGear))
  /** The typed name last added, for screen readers; null once typing starts again. */
  const [said, setSaid] = React.useState<string | null>(null)

  /** Adds a name, or shows why not. The needs it left, or null when it was refused. */
  function add(name: string): readonly string[] | null {
    const added = addTemplateNeed(needs, name, choices)
    if ('error' in added) {
      onError(added.error)
      return null
    }
    onError(undefined)
    onNeedsChange(added.needs)
    // A typed name joins the choices in front, where it is seen.
    setChoices((current) => [...added.needs.filter((need) => !current.includes(need)), ...current])
    return added.needs
  }

  function toggle(name: string): void {
    if (!needs.includes(name)) {
      add(name)
      return
    }
    onError(undefined)
    setSaid(null)
    onNeedsChange(needs.filter((need) => need !== name))
  }

  function addTyped(): void {
    const added = add(text)
    if (added !== null) {
      onTextChange('')
      // Nothing to say when it was on the list already.
      setSaid(added.find((name) => !needs.includes(name)) ?? null)
    }
    inputRef.current?.focus()
  }

  // Enter adds the typed name rather than saving the dialog; with nothing typed
  // it saves, as in the other fields.
  // A held Enter repeats: past the first press it must neither add nor save.
  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    if (event.repeat) {
      event.preventDefault()
      return
    }
    if (text.trim() === '') return
    event.preventDefault()
    addTyped()
  }

  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-2">
      <Label id={labelId} htmlFor={inputId}>
        {FIELD_LABEL}
      </Label>
      {choices.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {choices.map((name) => {
            const chosen = needs.includes(name)
            const Icon = chosen ? Check : Plus
            return (
              <li key={name} className="max-w-full">
                <Button
                  type="button"
                  variant={chosen ? 'secondary' : 'outline'}
                  aria-pressed={chosen}
                  className={cn('h-11 max-w-full rounded-full', !chosen && 'border-dashed')}
                  onClick={() => toggle(name)}
                >
                  <Icon aria-hidden="true" />
                  <span className="truncate">{name}</span>
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          ref={inputRef}
          id={inputId}
          value={text}
          onChange={(event) => {
            onTextChange(event.target.value)
            setSaid(null)
            onError(undefined)
          }}
          onKeyDown={handleKeyDown}
          placeholder="Another item"
          autoComplete="off"
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : errorId}
          className="h-11 min-w-0 flex-1"
        />
        <Button
          type="button"
          variant="outline"
          className="h-11 shrink-0"
          aria-label="Add gear"
          onClick={addTyped}
        >
          Add
        </Button>
      </div>
      {error !== undefined && (
        <p id={errorId} role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <p role="status" className="sr-only">
        {said === null ? '' : `Added ${said}`}
      </p>
    </div>
  )
}
