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
  /** `shared` seeds every block's Shared flag (the user's shareDetailsByDefault). */
  readonly build: (shared?: boolean) => DraftDetailBlock[]
}

const EMPTY = ''
// Hidden from other people unless the caller seeds it shared (cybond-specs#8).
const DEFAULT_SHARED = false

function newId(): string {
  return crypto.randomUUID()
}

function checklist(label: string, itemCount: number, shared: boolean): ChecklistBlock {
  return {
    id: newId(),
    kind: 'checklist',
    label,
    items: Array.from({ length: itemCount }, () => ({ id: newId(), text: EMPTY, done: false })),
    shared,
  }
}

function link(label: string, shared: boolean): LinkBlock {
  return { id: newId(), kind: 'link', label, url: EMPTY, shared }
}

function note(shared: boolean): NoteBlock {
  return { id: newId(), kind: 'note', text: EMPTY, shared }
}

const AGENDA_ITEMS = 3
const BRING_ITEMS = 2
const ERRAND_ITEMS = 3

export const DETAIL_TEMPLATES: readonly DetailTemplate[] = [
  {
    key: 'meeting',
    label: 'Meeting',
    build: (shared = DEFAULT_SHARED) => [
      checklist('Agenda', AGENDA_ITEMS, shared),
      link('Meeting link', shared),
    ],
  },
  {
    key: 'class',
    label: 'Class',
    build: (shared = DEFAULT_SHARED) => [note(shared), link('Class page', shared)],
  },
  {
    key: 'appointment',
    label: 'Appointment',
    build: (shared = DEFAULT_SHARED) => [checklist('Bring', BRING_ITEMS, shared), note(shared)],
  },
  {
    key: 'errand',
    label: 'Errand',
    build: (shared = DEFAULT_SHARED) => [checklist('To do', ERRAND_ITEMS, shared)],
  },
]
