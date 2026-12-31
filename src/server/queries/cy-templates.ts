import { z } from 'zod'
import { freshTemplateBlocks, templateNeeds, type EventTemplate } from '@/lib/event-templates'
import { cleanPersonText, MAX_GEAR_NAME_CHARACTERS } from '@/lib/chat/person-text'
import type { DraftDetailBlock } from '@/lib/detail-templates'
import { summarizeDetailBlock, summarizeDetailBlocks } from '@/lib/chat/detail-summary'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { getMyTemplatesFor } from '@/server/queries/event-templates'

// Cy's one read of My templates (cybond-specs#45). A plain module, never a
// server-action file and never client-reachable: only the chat tools import it.
// Its user id is the one the chat turn's caller authenticated, never a tool's
// input, and `getMyTemplatesFor` binds the read to it, so this can
// only ever read the caller's own templates. Templates stay owner-only
// (docs/agents/event-templates.md). `getCyTemplates` gives the model one bounded
// summary line per block; `applyCyTemplate` returns the full blocks for the
// proposal card only, and the proposeEvent tool slims them (`toModelOutput`)
// before the model sees the result. Names, titles and block text are the person's own
// text; the chat prompt treats tool results as data, not instructions.

/** Block lines reported per template before "+N more". */
const MAX_BLOCK_LINES = 5

export interface CyTemplate {
  /** Pass back to `proposeEvent` as `templateId`. */
  readonly id: string
  readonly name: string
  readonly title: string
  readonly durationMinutes: number
  /** One line per block: "checklist: Warm-up (2 items)". */
  readonly details: readonly string[]
  /** Gear it needs, by clean name. Left out when it needs none. */
  readonly needs?: readonly string[]
}

/** One of the caller's own templates, ready to ride a proposal card. */
export interface CyAppliedTemplate {
  readonly name: string
  readonly color: string | null
  /** The template's blocks under fresh block and item ids. */
  readonly details: readonly DraftDetailBlock[]
}

function blockLine(block: DetailBlock): string {
  if (block.kind === 'checklist') {
    const count = block.items.length
    return `checklist: ${block.label} (${count} ${count === 1 ? 'item' : 'items'})`
  }
  return `${block.kind}: ${summarizeDetailBlock(block)}`
}

/**
 * What a template needs, checked again and then written as the gear list Cy
 * reads writes it, so the same item matches. Two that then read the same are
 * one, and one that reads as nothing is dropped.
 */
function readableNeeds(stored: EventTemplate['needs']): readonly string[] {
  const names = templateNeeds(stored).map((name) => cleanPersonText(name, MAX_GEAR_NAME_CHARACTERS))
  return [...new Set(names)].filter((name) => name !== '')
}

function toCyTemplate(template: EventTemplate): CyTemplate {
  const needs = readableNeeds(template.needs)
  return {
    id: template.id,
    name: template.name,
    title: template.title,
    durationMinutes: template.durationMinutes,
    details: summarizeDetailBlocks(template.details, MAX_BLOCK_LINES, blockLine),
    ...(needs.length > 0 && { needs }),
  }
}

/** The caller's own templates, in the store's order. */
export async function getCyTemplates(userId: string): Promise<readonly CyTemplate[]> {
  return (await getMyTemplatesFor(userId)).map(toCyTemplate)
}

/**
 * One of the caller's own templates by id, with fresh block ids; null for
 * an id that is not a guid or not one of theirs.
 */
export async function applyCyTemplate(
  userId: string,
  input: unknown,
): Promise<CyAppliedTemplate | null> {
  const parsed = z.guid().safeParse(input)
  if (!parsed.success) return null
  const own = (await getMyTemplatesFor(userId)).find((template) => template.id === parsed.data)
  if (own === undefined) return null
  return { name: own.name, color: own.color, details: freshTemplateBlocks(own.details) }
}
