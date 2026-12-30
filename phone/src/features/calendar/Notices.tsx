import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Button } from '@/components/Button'
import { LEFT_OUT, Notice, olderCountsText, staleText } from '@/components/StaleNotice'
import type { OlderHabits } from '@/data/week-state'
import type { CalendarRange } from './types'

const MISSING = {
  offline: 'Some days need a connection.',
  failed: 'Some days did not load.',
} as const

export interface NoticesProps {
  readonly range: CalendarRange
  readonly empty: boolean
  readonly olderHabits: OlderHabits | null
  /** Some habit on screen says how often it was done this week. */
  readonly showsCounts: boolean
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** Why what is shown may be old or not all of it, and that there is nothing. */
export function Notices(props: NoticesProps): ReactElement | null {
  const { range, empty, showsCounts, today, timeZone, use24h } = props
  const { stale, partial, refresh } = range
  const at = { today, timeZone, use24h }
  // Stale events have a line that already speaks for all of the screen.
  const olderCounts = stale === null && showsCounts ? props.olderHabits : null
  const mayMiss = range.truncated || range.incomplete
  const lines: string[] = []
  // Shown only with something loaded, so there is a time.
  if (stale !== null) lines.push(staleText({ ...at, stale, loadedAtMs: range.loadedAtMs! }))
  if (olderCounts !== null) lines.push(olderCountsText({ ...at, ...olderCounts }))
  if (partial === 'loading') lines.push('Some days are loading.')
  if (partial === 'failed') lines.push(MISSING[stale === 'offline' ? 'offline' : 'failed'])
  if (mayMiss) lines.push(LEFT_OUT)
  if (empty && partial === null && !mayMiss) lines.push('Nothing planned')
  if (lines.length === 0) return null
  const helpsToTry =
    stale === 'failed' || (stale === null && (range.incomplete || olderCounts?.failed === true))

  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
      <View className="shrink gap-1">
        {lines.map((line) => (
          <Notice key={line} text={line} />
        ))}
      </View>
      {helpsToTry ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
    </View>
  )
}
