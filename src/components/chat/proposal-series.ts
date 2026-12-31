import type { DayEvent } from '@/components/chat/day-proposal-preview'

/** The zone this browser is in: a card's day and times are read and saved in it. */
export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** `This overlaps a fixed event: Work.` — names every overlapped fixed event; null for none. */
export function fixedWarning(overlaps: readonly DayEvent[]): string | null {
  if (overlaps.length === 0) return null
  const names = overlaps.map((event) => event.title).join(', ')
  return overlaps.length === 1
    ? `This overlaps a fixed event: ${names}.`
    : `This overlaps fixed events: ${names}.`
}
