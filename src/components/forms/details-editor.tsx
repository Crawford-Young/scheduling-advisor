'use client'

import * as React from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react'
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Textarea,
} from '@/lib/ui'
import {
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_ITEM_LENGTH,
  MAX_CHECKLIST_LABEL_LENGTH,
  MAX_DETAIL_BLOCKS,
  MAX_LINK_LABEL_LENGTH,
  MAX_LINK_URL_LENGTH,
  MAX_NOTE_TEXT_LENGTH,
  type ChecklistBlock,
  type DetailBlock,
  type LinkBlock,
  type NoteBlock,
} from '@/lib/schemas/detail-blocks'
import { DETAIL_TEMPLATES } from '@/lib/detail-templates'
import {
  detailBlockNames,
  newChecklistBlock,
  newChecklistItem,
  newLinkBlock,
  newNoteBlock,
} from '@/lib/detail-blocks-draft'
import { summarizeSessionPlan } from '@/lib/session-plan-format'

const ICON_CLASS = 'size-4'
const MIN_CHECKLIST_ITEMS_SHOWN_REMOVABLE = 2
const FIRST_ORDINAL = 1
const STEP = 1

// Templates are fixed code; their size is known up front, so the menu can
// disable one that would overflow the cap without building it.
const TEMPLATE_SIZES: ReadonlyMap<string, number> = new Map(
  DETAIL_TEMPLATES.map((t) => [t.key, t.build().length]),
)

/** The form error, the block at fault (null for the whole list), and a counter so repeats re-announce. */
export interface DetailsEditorError {
  readonly text: string
  readonly blockId: string | null
  readonly id: number
}

export interface DetailsEditorProps {
  readonly blocks: readonly DetailBlock[]
  readonly onChange: (blocks: DetailBlock[]) => void
  readonly error: DetailsEditorError | null
}

interface BlockActionsProps {
  readonly name: string
  readonly isFirst: boolean
  readonly isLast: boolean
  readonly canMove: boolean
  readonly onMove: (step: number) => void
  readonly onRemove: () => void
}

function BlockActions({
  name,
  isFirst,
  isLast,
  canMove,
  onMove,
  onRemove,
}: BlockActionsProps): React.JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-1">
      {canMove && (
        <>
          {/* aria-disabled, not disabled: a natively disabled button drops focus. */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Move ${name} up`}
            aria-disabled={isFirst}
            onClick={() => !isFirst && onMove(-STEP)}
          >
            <ArrowUp aria-hidden="true" className={ICON_CLASS} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Move ${name} down`}
            aria-disabled={isLast}
            onClick={() => !isLast && onMove(STEP)}
          >
            <ArrowDown aria-hidden="true" className={ICON_CLASS} />
          </Button>
        </>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
      >
        <Trash2 aria-hidden="true" className={ICON_CLASS} />
      </Button>
    </div>
  )
}

function NoteFields({
  name,
  block,
  onChange,
}: {
  readonly name: string
  readonly block: NoteBlock
  readonly onChange: (block: NoteBlock) => void
}): React.JSX.Element {
  return (
    <Textarea
      aria-label={`${name} text`}
      value={block.text}
      maxLength={MAX_NOTE_TEXT_LENGTH}
      placeholder="Write a note"
      className="min-h-16"
      onChange={(e) => onChange({ ...block, text: e.target.value })}
    />
  )
}

function LinkFields({
  name,
  block,
  onChange,
}: {
  readonly name: string
  readonly block: LinkBlock
  readonly onChange: (block: LinkBlock) => void
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input
        aria-label={`${name} label`}
        value={block.label}
        maxLength={MAX_LINK_LABEL_LENGTH}
        placeholder="Label"
        onChange={(e) => onChange({ ...block, label: e.target.value })}
      />
      <Input
        type="url"
        aria-label={`${name} address`}
        value={block.url}
        maxLength={MAX_LINK_URL_LENGTH}
        placeholder="https://"
        onChange={(e) => onChange({ ...block, url: e.target.value })}
      />
    </div>
  )
}

function ChecklistFields({
  name,
  block,
  onChange,
}: {
  readonly name: string
  readonly block: ChecklistBlock
  readonly onChange: (block: ChecklistBlock) => void
}): React.JSX.Element {
  function setItem(index: number, patch: Partial<ChecklistBlock['items'][number]>): void {
    onChange({
      ...block,
      items: block.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    })
  }

  const removable = block.items.length >= MIN_CHECKLIST_ITEMS_SHOWN_REMOVABLE

  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label={`${name} label`}
        value={block.label}
        maxLength={MAX_CHECKLIST_LABEL_LENGTH}
        placeholder="Label"
        onChange={(e) => onChange({ ...block, label: e.target.value })}
      />
      <ul className="flex flex-col gap-2">
        {block.items.map((item, index) => {
          const itemName = `${name} item ${index + FIRST_ORDINAL}`
          return (
            <li key={item.id} className="flex items-center gap-2">
              <Checkbox
                aria-label={`${itemName} done`}
                checked={item.done}
                onCheckedChange={(checked) => setItem(index, { done: checked === true })}
              />
              <Input
                aria-label={itemName}
                value={item.text}
                maxLength={MAX_CHECKLIST_ITEM_LENGTH}
                placeholder="Item"
                onChange={(e) => setItem(index, { text: e.target.value })}
              />
              {removable && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove item ${index + FIRST_ORDINAL} from ${name}`}
                  onClick={() =>
                    onChange({ ...block, items: block.items.filter((_, i) => i !== index) })
                  }
                >
                  <X aria-hidden="true" className={ICON_CLASS} />
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {block.items.length < MAX_CHECKLIST_ITEMS && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          aria-label={`Add item to ${name}`}
          onClick={() => onChange({ ...block, items: [...block.items, newChecklistItem()] })}
        >
          <Plus aria-hidden="true" className={ICON_CLASS} />
          Add item
        </Button>
      )}
    </div>
  )
}

function BlockFields({
  name,
  block,
  onChange,
}: {
  readonly name: string
  readonly block: DetailBlock
  readonly onChange: (block: DetailBlock) => void
}): React.JSX.Element {
  switch (block.kind) {
    case 'note':
      return <NoteFields name={name} block={block} onChange={onChange} />
    case 'link':
      return <LinkFields name={name} block={block} onChange={onChange} />
    case 'checklist':
      return <ChecklistFields name={name} block={block} onChange={onChange} />
    case 'exercise':
      // Read-only: exercise plans are written elsewhere; the dialog can only remove one.
      return <p className="text-muted-foreground text-sm">{summarizeSessionPlan(block.plan)}</p>
  }
}

/**
 * The event dialog's Details section: add (blank or from a template), edit,
 * reorder and remove note, checklist and link blocks; an exercise block shows
 * read-only with only Remove. Every edit emits the full list.
 */
export function DetailsEditor({ blocks, onChange, error }: DetailsEditorProps): React.JSX.Element {
  const baseId = React.useId()
  const headingId = `${baseId}-heading`
  const errorId = `${baseId}-error`
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  const names = detailBlockNames(blocks)
  const room = MAX_DETAIL_BLOCKS - blocks.length

  function replace(index: number, block: DetailBlock): void {
    onChange(blocks.map((b, i) => (i === index ? block : b)))
  }

  function move(index: number, step: number): void {
    const next = [...blocks]
    const [moved] = next.splice(index, 1)
    next.splice(index + step, 0, moved!)
    onChange(next)
  }

  function remove(index: number): void {
    onChange(blocks.filter((_, i) => i !== index))
    // The removed block's button is gone; keep focus inside the section.
    headingRef.current?.focus()
  }

  function append(added: readonly DetailBlock[]): void {
    onChange([...blocks, ...added])
  }

  return (
    <section
      aria-labelledby={headingId}
      className="border-border flex flex-col gap-3 border-t pt-3"
    >
      <h3
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-sm leading-none font-medium focus-visible:outline-none"
      >
        Details
      </h3>

      {blocks.length > 0 && (
        <ol className="flex flex-col gap-3">
          {blocks.map((block, index) => {
            const name = names[index]!
            const nameId = `${baseId}-block-${index}`
            return (
              <li key={block.id}>
                <div
                  role="group"
                  aria-labelledby={nameId}
                  aria-describedby={error?.blockId === block.id ? errorId : undefined}
                  className="border-border flex flex-col gap-2 rounded-md border p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p id={nameId} className="text-muted-foreground text-xs font-medium">
                      {name}
                    </p>
                    <BlockActions
                      name={name}
                      isFirst={index === 0}
                      isLast={index === blocks.length - 1}
                      canMove={block.kind !== 'exercise'}
                      onMove={(step) => move(index, step)}
                      onRemove={() => remove(index)}
                    />
                  </div>
                  <BlockFields
                    name={name}
                    block={block}
                    onChange={(next) => replace(index, next)}
                  />
                </div>
              </li>
            )
          })}
        </ol>
      )}

      {room > 0 && (
        <div className="flex flex-wrap gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm">
                Add from template
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {DETAIL_TEMPLATES.map((template) => (
                <DropdownMenuItem
                  key={template.key}
                  disabled={TEMPLATE_SIZES.get(template.key)! > room}
                  onSelect={() => append(template.build())}
                >
                  {template.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button type="button" variant="ghost" size="sm" onClick={() => append([newNoteBlock()])}>
            <Plus aria-hidden="true" className={ICON_CLASS} />
            Add note
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => append([newChecklistBlock()])}
          >
            <Plus aria-hidden="true" className={ICON_CLASS} />
            Add checklist
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => append([newLinkBlock()])}>
            <Plus aria-hidden="true" className={ICON_CLASS} />
            Add link
          </Button>
        </div>
      )}

      {/* Always mounted so it is a live region before text arrives; the text sits in a
          span keyed by a counter, so the same message twice is a new node, announced again. */}
      <p id={errorId} role="alert" className="text-destructive text-sm empty:hidden">
        {error !== null && <span key={error.id}>{error.text}</span>}
      </p>
    </section>
  )
}
