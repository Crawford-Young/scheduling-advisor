import type { BlockedSites, UnblockWindow } from '@/lib/site-blocking'

// Fixtures for the extension's tests: one day, named by its clock times.

const DAY = '2026-03-10'

export function iso(time: string): string {
  return new Date(`${DAY}T${time}:00.000Z`).toISOString()
}

/** The instant a clock time stands for, in milliseconds. */
export function at(time: string): number {
  return Date.parse(iso(time))
}

export function windowOf(start: string, end: string, title: string): UnblockWindow {
  return { start: iso(start), end: iso(end), title }
}

export function listOf(
  rules: BlockedSites['rules'],
  windows: readonly UnblockWindow[] = [],
): BlockedSites {
  return { rules, windows }
}
