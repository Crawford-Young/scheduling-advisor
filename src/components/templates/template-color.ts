import { EVENT_COLORS, type CalendarEventColor } from '@/lib/ui'

// A template's colour as the Templates page shows and edits it (#828): the
// list's swatch and the form dialog read it the same way. Client-side only: it
// takes the event colours from `@/lib/ui`, so it stays out of
// `src/lib/event-templates.ts`, which the schema and the actions import.

/** The no-colour choice; a template keeps it as null. */
export const DEFAULT_COLOR: CalendarEventColor = 'default'

/** The stored colour as a known event colour; null or an unknown value is the default. */
export function knownColor(color: string | null): CalendarEventColor {
  return EVENT_COLORS.find((c) => c === color) ?? DEFAULT_COLOR
}

/** A picked colour as a template stores it. */
export function storedColor(color: CalendarEventColor): string | null {
  return color === DEFAULT_COLOR ? null : color
}

/** The colour in words ("Blue"), so a swatch never says it alone. */
export function colorName(color: CalendarEventColor): string {
  return color.charAt(0).toUpperCase() + color.slice(1)
}
