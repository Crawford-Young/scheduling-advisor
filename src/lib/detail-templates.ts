// Detail-block templates for the event dialog's "Add from template" menu. Pure
// code constants, no table: each template is a function returning fresh DRAFT
// blocks with fresh ids on every call. A draft may hold empty user-fill fields
// (a link's url, a note's text, a checklist item's text); the dialog validates
// the whole list with `detailBlocksSchema` on submit. No template ever ships an
// exercise block (those are written by Cy) or a non-https url.

import type { ChecklistBlock, LinkBlock, NoteBlock } from '@/lib/schemas/detail-blocks'

/** A block a template seeds: a note, checklist or link, possibly with empty fill fields. */
export type DraftDetailBlock = NoteBlock | ChecklistBlock | LinkBlock

export type DetailTemplateKey = 'meeting' | 'class' | 'appointment' | 'errand'

export interface DetailTemplate {
  readonly key: DetailTemplateKey
  readonly label: string
  readonly build: () => DraftDetailBlock[]
}

const EMPTY = ''

function newId(): string {
  return crypto.randomUUID()
}

function checklist(label: string, itemCount: number): ChecklistBlock {
  return {
    id: newId(),
    kind: 'checklist',
    label,
    items: Array.from({ length: itemCount }, () => ({ id: newId(), text: EMPTY, done: false })),
  }
}

function link(label: string): LinkBlock {
  return { id: newId(), kind: 'link', label, url: EMPTY }
}

function note(): NoteBlock {
  return { id: newId(), kind: 'note', text: EMPTY }
}

const AGENDA_ITEMS = 3
const BRING_ITEMS = 2
const ERRAND_ITEMS = 3

export const DETAIL_TEMPLATES: readonly DetailTemplate[] = [
  {
    key: 'meeting',
    label: 'Meeting',
    build: () => [checklist('Agenda', AGENDA_ITEMS), link('Meeting link')],
  },
  { key: 'class', label: 'Class', build: () => [note(), link('Class page')] },
  {
    key: 'appointment',
    label: 'Appointment',
    build: () => [checklist('Bring', BRING_ITEMS), note()],
  },
  { key: 'errand', label: 'Errand', build: () => [checklist('To do', ERRAND_ITEMS)] },
]
