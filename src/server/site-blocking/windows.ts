import { titleKey, type UnblockWindow } from '@/lib/site-blocking'

// When a blocked site is open (#841, docs/agents/site-blocking.md): during an
// event whose whole title is on its rule. A pure, server-only module; the
// store reads the events and the endpoint answers the windows.

/** The three columns of an event this feature reads. */
export interface TimedEvent {
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
}

interface OpenWindow {
  readonly key: string
  readonly title: string
  readonly start: number
  readonly end: number
}

function compare(a: OpenWindow, b: OpenWindow): number {
  return a.start - b.start || (a.key < b.key ? -1 : 1)
}

/**
 * The windows the events open for the rules' titles, earliest first, at the
 * events' own start and end. Windows of one title that overlap or touch are
 * one; those of two titles stay apart, since they can open different sites.
 */
export function unblockWindows(
  events: readonly TimedEvent[],
  ruleTitles: readonly string[],
): readonly UnblockWindow[] {
  const wanted = new Set(ruleTitles.map(titleKey))
  const open = events
    .flatMap(({ title, startAt, endAt }): OpenWindow[] => {
      const key = titleKey(title)
      if (!wanted.has(key) || startAt === null || endAt === null || startAt >= endAt) return []
      return [{ key, title: title.trim(), start: startAt.getTime(), end: endAt.getTime() }]
    })
    .sort(compare)
  // Per title, the window still growing; `merged` keeps the order they began in.
  const merged: OpenWindow[] = []
  const latest = new Map<string, number>()
  for (const next of open) {
    const at = latest.get(next.key)
    const last = at === undefined ? undefined : merged[at]
    if (at !== undefined && last !== undefined && next.start <= last.end) {
      merged[at] = { ...last, end: Math.max(last.end, next.end) }
    } else {
      latest.set(next.key, merged.push(next) - 1)
    }
  }
  return merged.map(({ title, start, end }) => ({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    title,
  }))
}
