import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Button } from '@/components/Button'
import { formatDayTitle, localDateOf } from '@/pure/days'
import { formatTime } from '@/pure/event-time'
import type { CalendarRange } from './types'

const WHY = { offline: 'Offline. ', failed: 'Could not refresh. ', kept: '' } as const
const MISSING = {
  offline: 'Some days need a connection.',
  failed: 'Some days did not load.',
} as const

export interface NoticesProps {
  readonly range: CalendarRange
  readonly empty: boolean
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** "Loaded at 7:40 AM.", with the day when that was not today. */
function loadedText(loadedAtMs: number, { today, timeZone, use24h }: NoticesProps): string {
  const time = formatTime(new Date(loadedAtMs).toISOString(), timeZone, use24h)
  const date = localDateOf(loadedAtMs, timeZone)
  return date === today ? `Loaded at ${time}.` : `Loaded on ${formatDayTitle(date)} at ${time}.`
}

function Notice({ text }: { readonly text: string }): ReactElement {
  return (
    <Text
      accessibilityLiveRegion="polite"
      className="font-sans text-[13px] leading-[18px] text-muted-foreground"
    >
      {text}
    </Text>
  )
}

/** Why what is shown may be old or not all of it, and that there is nothing. */
export function Notices(props: NoticesProps): ReactElement | null {
  const { range, empty } = props
  const { stale, loadedAtMs, truncated, refresh } = range
  const lines: string[] = []
  if (stale !== null) {
    const when = loadedAtMs === null ? '' : loadedText(loadedAtMs, props)
    lines.push(`${WHY[stale]}${when}`.trim())
  }
  if (range.partial) lines.push(MISSING[stale === 'offline' ? 'offline' : 'failed'])
  if (truncated) lines.push('Some events are left out.')
  if (empty && !range.partial) lines.push('Nothing planned')
  if (lines.length === 0) return null

  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
      <View className="shrink gap-1">
        {lines.map((line) => (
          <Notice key={line} text={line} />
        ))}
      </View>
      {stale === 'failed' ? <Button label="Try again" look="outline" onPress={refresh} /> : null}
    </View>
  )
}
