// Where the events of one day stand: columns for those that overlap, a smallest height for short
// ones, and the free room around them that a finger may use. All in minutes, so that a view only
// multiplies by its height of an hour.

import { MINUTES_PER_DAY, type DayPart } from './calendar-parts'
import type { ScheduleEvent } from './types'

/** The least a block is drawn with: a line of text. */
export const MIN_BLOCK_MINUTES = 24

const MS_PER_MINUTE = 60_000

/** When a timed event is over. One without an end runs for as long as its block is drawn. */
export function endMsOf({ startAt, endAt }: Pick<ScheduleEvent, 'startAt' | 'endAt'>): number {
  return endAt === null
    ? Date.parse(startAt) + MIN_BLOCK_MINUTES * MS_PER_MINUTE
    : Date.parse(endAt)
}

export interface LayoutSizes {
  /** The least a block is drawn with. */
  readonly minMinutes: number
  /** The least a finger needs. */
  readonly targetMinutes: number
}

export interface PlacedPart {
  readonly part: DayPart
  readonly top: number
  readonly bottom: number
  /** Shares of the day's width, 0 to 1. */
  readonly left: number
  readonly width: number
  /** Free minutes above and below that also count as the event. */
  readonly roomAbove: number
  readonly roomBelow: number
}

interface Box {
  readonly part: DayPart
  readonly top: number
  readonly bottom: number
  readonly column: number
}

interface Block extends Box {
  readonly columns: number
  readonly span: number
}

function overlaps(a: Box, b: Pick<Box, 'top' | 'bottom'>): boolean {
  return a.top < b.bottom && b.top < a.bottom
}

/** Lets each box of a group take the free columns to its right. */
function widen(group: readonly Box[]): Block[] {
  const columns = Math.max(...group.map((box) => box.column)) + 1
  return group.map((box) => {
    const taken = group
      .filter((other) => other.column > box.column && overlaps(other, box))
      .map((other) => other.column)
    return { ...box, columns, span: Math.min(columns, ...taken) - box.column }
  })
}

/** Takes the parts by start. A group is a run of events with no free moment between them. */
function toBlocks(parts: readonly DayPart[], minMinutes: number): Block[] {
  const blocks: Block[] = []
  let group: Box[] = []
  let groupEnd = 0
  for (const part of parts) {
    const top = Math.min(part.startMinute, MINUTES_PER_DAY - minMinutes)
    const bottom = Math.max(part.endMinute, top + minMinutes)
    if (group.length > 0 && top >= groupEnd) {
      blocks.push(...widen(group))
      group = []
    }
    const taken = new Set(
      group.filter((box) => overlaps(box, { top, bottom })).map((box) => box.column),
    )
    let column = 0
    while (taken.has(column)) column += 1
    group.push({ part, top, bottom, column })
    groupEnd = Math.max(groupEnd, bottom)
  }
  return group.length > 0 ? [...blocks, ...widen(group)] : blocks
}

/** Whether two blocks stand under each other, in the same or in different groups. */
function sharesWidth(a: Block, b: Block): boolean {
  // Whole numbers, so that thirds don't miss each other.
  return (
    a.column * b.columns < (b.column + b.span) * a.columns &&
    b.column * a.columns < (a.column + a.span) * b.columns
  )
}

function place(block: Block, blocks: readonly Block[], targetMinutes: number): PlacedPart {
  const { part, top, bottom, column, columns, span } = block
  const missing = Math.max(0, targetMinutes - (bottom - top))
  let freeAbove = top
  let freeBelow = MINUTES_PER_DAY - bottom
  for (const other of blocks) {
    if (other === block || !sharesWidth(block, other)) continue
    // Half of a gap is the neighbour's.
    if (other.bottom <= top) freeAbove = Math.min(freeAbove, (top - other.bottom) / 2)
    else freeBelow = Math.min(freeBelow, (other.top - bottom) / 2)
  }
  const roomBelow = Math.min(freeBelow, Math.max(missing / 2, missing - freeAbove))
  return {
    part,
    top,
    bottom,
    left: column / columns,
    width: span / columns,
    roomAbove: Math.min(freeAbove, missing - roomBelow),
    roomBelow,
  }
}

/** Takes the parts of one day in reading order, and keeps it. */
export function placeParts(parts: readonly DayPart[], sizes: LayoutSizes): PlacedPart[] {
  const blocks = toBlocks(parts, sizes.minMinutes)
  return blocks.map((block) => place(block, blocks, sizes.targetMinutes))
}
